"""Free-tier guarded Supermemory storage for room-scoped agent notes."""

from __future__ import annotations

import os
import uuid
import asyncio
import sqlite3
import re
from pathlib import Path
from typing import Any

import httpx

API_BASE = "https://api.supermemory.ai"
FREE_BALANCE_RESERVE_USD = 0.10
FREE_MONTHLY_CREDIT_USD = 5.00
MAX_NOTE_CHARS = 2_000
MAX_QUERY_CHARS = 500
MAX_RESULTS = 3
MAX_ROOM_NOTES = 1_000
MAX_TOTAL_NOTES = 10_000
MAX_MEMORY_CALLS_PER_MINUTE = 60


class MemoryUnavailable(Exception):
    pass


def room_namespace(room_id: str) -> str:
    try:
        normalized = str(uuid.UUID(room_id))
    except ValueError as error:
        raise ValueError("room_id must be a UUID") from error
    return f"room_{normalized.replace('-', '_')}"


class RoomMemory:
    """Uses Supermemory when available and a durable local SQLite FTS index otherwise."""

    def __init__(self) -> None:
        self.api_key = os.environ.get("SUPERMEMORY_API_KEY", "").strip()
        self.usage_lock = asyncio.Lock()
        self.request_lock = asyncio.Lock()
        self.request_times: dict[str, list[float]] = {}
        self.database_path = Path(os.environ.get(
            "ROOM_MEMORY_DB", str(Path(__file__).parent / "data" / "room-memory.sqlite3")
        ))
        self._initialize_local()

    @property
    def enabled(self) -> bool:
        return True

    async def save(self, room_id: str, note: str, agent_id: str) -> dict[str, Any]:
        namespace = room_namespace(room_id)
        await self._limit_room_calls(namespace)
        content = note.strip()
        if not content or len(content) > MAX_NOTE_CHARS:
            raise ValueError(f"note must contain 1 to {MAX_NOTE_CHARS} characters")
        agent = _safe_label(agent_id, "agent")
        estimated_cost = (len(content) / 4 * 0.000005) * 2
        # Always persist locally first; this is the durable fallback and keeps
        # notes available if the hosted API is down or its free quota is spent.
        await asyncio.to_thread(self._save_local, namespace, content, agent)
        async with self.usage_lock:
            try:
                await self._require_free_balance(estimated_cost)
                await self._request(
                    "POST",
                    f"/ns/{namespace}/document",
                    json={
                    "id": f"room-note-{uuid.uuid4()}",
                    "content": content,
                    "taskType": "memory",
                    "metadata": {"kind": "collaboration_note", "agent": agent},
                    "supportingContext": (
                        "Shared coding-room memory. Keep durable project decisions, discoveries, "
                        "constraints, and concise agent handoffs. Do not infer file ownership from notes."
                    ),
                    },
                )
            except MemoryUnavailable:
                pass
        return {"saved": True, "local": True}

    async def search(self, room_id: str, query: str) -> list[str]:
        namespace = room_namespace(room_id)
        await self._limit_room_calls(namespace)
        clean_query = query.strip()
        if not clean_query or len(clean_query) > MAX_QUERY_CHARS:
            raise ValueError(f"query must contain 1 to {MAX_QUERY_CHARS} characters")
        try:
            async with self.usage_lock:
                await self._require_free_balance(0.000005)
                response = await self._request(
                    "POST",
                    f"/ns/{namespace}/search",
                    json={"query": clean_query, "searchMode": "memories", "limit": MAX_RESULTS, "threshold": 0.3},
                )
        except MemoryUnavailable:
            return await asyncio.to_thread(self._search_local, namespace, clean_query)
        results = response.get("results", []) if isinstance(response, dict) else []
        memories: list[str] = []
        if isinstance(results, list):
            for item in results:
                if not isinstance(item, dict):
                    continue
                text = item.get("memory") or item.get("chunk")
                if isinstance(text, str) and text.strip():
                    memories.append(text.strip()[:600])
        local_memories = await asyncio.to_thread(self._search_local, namespace, clean_query)
        # Hosted semantic matches first, with local lexical recall filling gaps.
        return list(dict.fromkeys(memories + local_memories))[:MAX_RESULTS]

    async def _limit_room_calls(self, room: str) -> None:
        now = asyncio.get_running_loop().time()
        async with self.request_lock:
            times = [stamp for stamp in self.request_times.get(room, []) if now - stamp < 60]
            if len(times) >= MAX_MEMORY_CALLS_PER_MINUTE:
                self.request_times[room] = times
                raise MemoryUnavailable("Room memory is temporarily rate-limited. Try again in a minute.")
            times.append(now)
            self.request_times[room] = times
            if len(self.request_times) > 512:
                for key, history in list(self.request_times.items()):
                    active = [stamp for stamp in history if now - stamp < 60]
                    if active:
                        self.request_times[key] = active
                    else:
                        self.request_times.pop(key, None)

    def _connect(self) -> sqlite3.Connection:
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.database_path, timeout=10)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=10000")
        return connection

    def _initialize_local(self) -> None:
        with self._connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS room_notes (id TEXT PRIMARY KEY, room TEXT NOT NULL, content TEXT NOT NULL, agent TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")
            db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS room_notes_fts USING fts5(content, room UNINDEXED, content='room_notes', content_rowid='rowid', tokenize='unicode61')")
            db.executescript("""
                CREATE TRIGGER IF NOT EXISTS room_notes_ai AFTER INSERT ON room_notes BEGIN
                    INSERT INTO room_notes_fts(rowid, content, room) VALUES (new.rowid, new.content, new.room);
                END;
                CREATE TRIGGER IF NOT EXISTS room_notes_ad AFTER DELETE ON room_notes BEGIN
                    INSERT INTO room_notes_fts(room_notes_fts, rowid, content, room)
                    VALUES ('delete', old.rowid, old.content, old.room);
                END;
            """)

    def _save_local(self, room: str, content: str, agent: str) -> None:
        with self._connect() as db:
            db.execute("DELETE FROM room_notes WHERE created_at < datetime('now', '-180 days')")
            stale_room_notes = db.execute(
                "SELECT id FROM room_notes WHERE room=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?",
                (room, MAX_ROOM_NOTES - 1),
            ).fetchall()
            db.executemany("DELETE FROM room_notes WHERE id=?", stale_room_notes)
            total = db.execute("SELECT COUNT(*) FROM room_notes").fetchone()[0]
            overflow = max(0, total - MAX_TOTAL_NOTES + 1)
            if overflow:
                oldest_notes = db.execute(
                    "SELECT id FROM room_notes ORDER BY created_at ASC, rowid ASC LIMIT ?", (overflow,)
                ).fetchall()
                db.executemany("DELETE FROM room_notes WHERE id=?", oldest_notes)
            db.execute("INSERT INTO room_notes(id, room, content, agent) VALUES (?, ?, ?, ?)", (str(uuid.uuid4()), room, content, agent))

    def _search_local(self, room: str, query: str) -> list[str]:
        terms = [term for term in re.findall(r"[\w-]+", query) if len(term) > 1][:12]
        if not terms:
            return []
        match = " OR ".join('"' + term.replace('"', '""') + '"' for term in terms)
        try:
            with self._connect() as db:
                rows = db.execute("SELECT n.content FROM room_notes_fts f JOIN room_notes n ON n.rowid=f.rowid WHERE room_notes_fts MATCH ? AND f.room=? AND n.created_at >= datetime('now', '-180 days') ORDER BY bm25(room_notes_fts), n.created_at DESC LIMIT ?", (match, room, MAX_RESULTS)).fetchall()
        except sqlite3.OperationalError:
            return []
        return [row[0][:600] for row in rows]

    async def _require_free_balance(self, estimated_cost: float) -> None:
        if not self.api_key:
            raise MemoryUnavailable("Room memory is not connected on the signaling service.")
        billing = await self._request("GET", "/v3/auth/billing")
        plan = str(billing.get("plan", "")).lower()
        credits = billing.get("credits")
        balance = credits.get("balance") if isinstance(credits, dict) else None
        if plan not in {"free", "api_free"}:
            raise MemoryUnavailable("Room memory is paused: the connected Supermemory account is not on Free.")
        if not isinstance(balance, (int, float)) or balance > FREE_MONTHLY_CREDIT_USD:
            raise MemoryUnavailable("Room memory is paused because this account has paid credits; no paid credits will be used.")
        if balance <= estimated_cost + FREE_BALANCE_RESERVE_USD:
            raise MemoryUnavailable("Room memory reached its free usage limit and will resume after the monthly reset.")

    async def _request(self, method: str, route: str, **kwargs: Any) -> dict[str, Any]:
        if not self.api_key:
            raise MemoryUnavailable("Room memory is not connected on the signaling service.")
        try:
            async with httpx.AsyncClient(base_url=API_BASE, timeout=12) as client:
                response = await client.request(
                    method,
                    route,
                    headers={"Authorization": f"Bearer {self.api_key}"},
                    **kwargs,
                )
        except httpx.HTTPError as error:
            raise MemoryUnavailable("Supermemory could not be reached. Room memory is temporarily unavailable.") from error

        if response.status_code == 402:
            raise MemoryUnavailable("Room memory reached its free usage limit and will resume after the monthly reset.")
        if response.status_code in {401, 403}:
            raise MemoryUnavailable("Room memory could not authenticate. Check the server's Supermemory connection.")
        if response.is_error:
            raise MemoryUnavailable(f"Supermemory returned an error ({response.status_code}).")
        try:
            payload = response.json()
        except ValueError as error:
            raise MemoryUnavailable("Supermemory returned an unreadable response.") from error
        return payload if isinstance(payload, dict) else {}


def _safe_label(value: str, fallback: str) -> str:
    clean = "".join(char for char in value.strip() if char.isalnum() or char in "_-.")[:80]
    return clean or fallback


room_memory = RoomMemory()
