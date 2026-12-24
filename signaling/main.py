"""Small, in-memory WebSocket signaling service for two WebRTC peers."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import os
import secrets
import time
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse

from room_memory import MemoryUnavailable, room_memory

mcp_server = FastMCP(
    "Agent Collaboration Room Memory",
    instructions=(
        "Use room memory to share durable decisions and concise handoffs between coding agents. "
        "Search once when starting a task or when context is missing. Save only decisions, discoveries, "
        "constraints, and handoffs; never dump chat transcripts or file contents. Keep notes short. "
        "The connection supplies the room automatically. Never share credentials."
    ),
    stateless_http=True,
)


@mcp_server.tool()
async def search_room_memory(query: str, room_id: str = "") -> str:
    """Search relevant decisions and handoffs before starting or editing. The connection selects the room."""
    try:
        await require_active_room(room_id)
        memories = await room_memory.search(room_id, query)
    except (ValueError, MemoryUnavailable) as error:
        return str(error)
    if not memories:
        return "No shared room memory matches that query."
    return "\n".join(f"- {memory}" for memory in memories)


@mcp_server.tool()
async def save_room_memory(note: str, agent_id: str = "agent", room_id: str = "") -> str:
    """Save a concise decision, discovery, constraint, or handoff after meaningful progress. The connection selects the room."""
    try:
        await require_active_room(room_id)
        await room_memory.save(room_id, note, agent_id)
    except (ValueError, MemoryUnavailable) as error:
        return str(error)
    return "Saved to shared room memory."


@asynccontextmanager
async def lifespan(_: FastAPI):
    async with mcp_server.session_manager.run():
        yield


app = FastAPI(title="Agent Collaboration Signaling", version="0.2.0", lifespan=lifespan)
trusted_hosts = {"127.0.0.1", "localhost", "testserver"}
trusted_hosts.update(host.strip().lower() for host in os.environ.get("MCP_ALLOWED_HOSTS", "").split(",") if host.strip())
if os.environ.get("RENDER_EXTERNAL_HOSTNAME"):
    trusted_hosts.add(os.environ["RENDER_EXTERNAL_HOSTNAME"].strip().lower())
app.add_middleware(TrustedHostMiddleware, allowed_hosts=sorted(trusted_hosts))


@app.middleware("http")
async def authorize_room_memory(request: Request, call_next: Any) -> Any:
    if request.url.path == "/mcp" or request.url.path.startswith("/mcp/"):
        room_id = request.query_params.get("room_id", "")
        token = request.query_params.get("token", "")
        if not room_id or not token or not await rooms.authorize_active_token(room_id, token):
            return JSONResponse({"error": "invalid or expired room capability"}, status_code=401)
        if request.method == "POST":
            body = await request.body()
            try:
                rpc = json.loads(body)
            except json.JSONDecodeError:
                rpc = None
            if isinstance(rpc, dict) and rpc.get("method") == "tools/call":
                arguments = rpc.get("params", {}).get("arguments", {}) if isinstance(rpc.get("params"), dict) else {}
                if not isinstance(arguments, dict) or arguments.get("room_id", room_id) != room_id:
                    return JSONResponse({"error": "room capability does not match tool room_id"}, status_code=403)
                arguments["room_id"] = room_id
                rpc["params"]["arguments"] = arguments
                body = json.dumps(rpc).encode("utf-8")

            async def receive_body() -> dict[str, Any]:
                return {"type": "http.request", "body": body, "more_body": False}

            request._receive = receive_body
    return await call_next(request)

SIGNAL_TYPES = {"signal.offer", "signal.answer", "signal.ice_candidate", "signal.heartbeat"}
MAX_MESSAGE_BYTES = 64 * 1024
MAX_ACTIVE_ROOMS = 250
MAX_CONNECTIONS_PER_MINUTE = 30
MAX_MESSAGES_PER_WINDOW = 120
MESSAGE_WINDOW_SECONDS = 10
LOCK_TTL_SECONDS = 30


@dataclass
class Peer:
    peer_id: str
    role: str
    websocket: WebSocket
    message_times: deque[float]


class RoomManager:
    """Keeps the two live peers in each room and forwards setup messages."""

    def __init__(self) -> None:
        self.rooms: dict[str, dict[str, Peer]] = {}
        self.capabilities: dict[str, dict[str, tuple[str, float]]] = {}
        self.file_locks: dict[tuple[str, str], dict[str, Any]] = {}
        self.lock_waiters: dict[tuple[str, str], deque[dict[str, Any]]] = defaultdict(deque)
        self.fencing_token = 0
        self.lock = asyncio.Lock()
        self.connection_attempts: dict[str, deque[float]] = defaultdict(deque)

    async def create_room(self) -> dict[str, Any]:
        now = time.time()
        room_id = str(uuid.uuid4())
        host_token = secrets.token_urlsafe(32)
        guest_token = secrets.token_urlsafe(32)
        expires_at = now + 24 * 60 * 60
        async with self.lock:
            self.capabilities = {key: value for key, value in self.capabilities.items() if next(iter(value.values()))[1] > now}
            self.capabilities[room_id] = {
                "host": (host_token, expires_at),
                "guest": (guest_token, expires_at),
            }
        return {"roomId": room_id, "hostToken": host_token, "guestToken": guest_token, "expiresAt": int(expires_at * 1000)}

    async def authorize(self, room_id: str, role: str, token: str) -> bool:
        async with self.lock:
            room = self.capabilities.get(room_id)
            credential = room.get(role) if room else None
            return bool(credential and credential[1] > time.time() and secrets.compare_digest(credential[0], token))

    async def authorize_any(self, room_id: str, token: str) -> bool:
        async with self.lock:
            room = self.capabilities.get(room_id, {})
            return any(expires_at > time.time() and secrets.compare_digest(secret, token)
                       for secret, expires_at in room.values())

    async def authorize_active_token(self, room_id: str, token: str) -> bool:
        async with self.lock:
            role = next((role for role, (secret, expiry) in self.capabilities.get(room_id, {}).items()
                         if expiry > time.time() and secrets.compare_digest(secret, token)), None)
            return bool(role and any(peer.role == role for peer in self.rooms.get(room_id, {}).values()))

    async def peer_for_token(self, room_id: str, token: str) -> Peer | None:
        async with self.lock:
            role = next((role for role, (secret, expiry) in self.capabilities.get(room_id, {}).items()
                         if expiry > time.time() and secrets.compare_digest(secret, token)), None)
            return next((peer for peer in self.rooms.get(room_id, {}).values() if peer.role == role), None) if role else None

    async def lock_operation(self, room_id: str, action: str, file_path: str, owner_id: str,
                             request_id: str | None = None, fencing_token: int | None = None) -> dict[str, Any]:
        key = (room_id, file_path)
        now = int(time.time() * 1000)
        async with self.lock:
            lock = self.file_locks.get(key)
            if lock and lock["expiresAt"] <= now:
                self.file_locks.pop(key, None)
                self._promote_lock_waiter(key)
                lock = self.file_locks.get(key)

            if action in {"acquire", "poll"}:
                if not request_id:
                    return {"status": "error", "message": "requestId is required"}
                if action == "acquire" and not (lock and lock["ownerId"] == owner_id):
                    queue = self.lock_waiters[key]
                    if not any(waiter["requestId"] == request_id for waiter in queue):
                        queue.append({"ownerId": owner_id, "requestId": request_id, "expiresAt": now + 120_000})
                    if not lock:
                        self._promote_lock_waiter(key)
                        lock = self.file_locks.get(key)
                if lock and lock["ownerId"] == owner_id:
                    return {"status": "acquired", "lock": lock}
                return {"status": "waiting", "lock": lock}

            if action == "cancel":
                self.lock_waiters[key] = deque(waiter for waiter in self.lock_waiters[key] if waiter["requestId"] != request_id)
                return {"status": "cancelled"}

            if action == "validate":
                valid = bool(lock and lock["ownerId"] == owner_id and lock["fencingToken"] == fencing_token and lock["expiresAt"] > now)
                return {"valid": valid}

            if action in {"renew", "release"}:
                if not lock or lock["ownerId"] != owner_id or lock["fencingToken"] != fencing_token:
                    return {"status": "stale"}
                if action == "renew":
                    lock["expiresAt"] = now + LOCK_TTL_SECONDS * 1000
                    return {"status": "renewed", "lock": lock}
                self.file_locks.pop(key, None)
                self._promote_lock_waiter(key)
                return {"status": "released", "next": self.file_locks.get(key)}

            if action == "list":
                return {"locks": [lock for (room, _), lock in self.file_locks.items() if room == room_id and lock["expiresAt"] > now]}
            return {"status": "error", "message": "Unknown lock action"}

    def _promote_lock_waiter(self, key: tuple[str, str]) -> None:
        if key in self.file_locks:
            return
        queue = self.lock_waiters.get(key)
        if not queue:
            return
        now = int(time.time() * 1000)
        while queue and queue[0]["expiresAt"] <= now:
            queue.popleft()
        if not queue:
            self.lock_waiters.pop(key, None)
            return
        next_request = queue.popleft()
        if not queue:
            self.lock_waiters.pop(key, None)
        self.fencing_token += 1
        self.file_locks[key] = {
            "path": key[1],
            "ownerId": next_request["ownerId"],
            "requestId": next_request["requestId"],
            "expiresAt": int(time.time() * 1000) + LOCK_TTL_SECONDS * 1000,
            "fencingToken": self.fencing_token,
        }

    async def register(self, room_id: str, peer_id: str, role: str, websocket: WebSocket) -> Peer | None:
        client_ip = websocket.client.host if websocket.client else "unknown"
        now = time.monotonic()
        rejection: tuple[int, str] | None = None
        async with self.lock:
            attempts = self.connection_attempts[client_ip]
            while attempts and now - attempts[0] > 60:
                attempts.popleft()
            if len(attempts) >= MAX_CONNECTIONS_PER_MINUTE:
                rejection = (1013, "Too many connection attempts; retry shortly")
            else:
                attempts.append(now)
            if len(self.connection_attempts) > 4096:
                for address, history in list(self.connection_attempts.items()):
                    while history and now - history[0] > 60:
                        history.popleft()
                    if not history:
                        self.connection_attempts.pop(address, None)

            if not rejection:
                peers = self.rooms.setdefault(room_id, {})
                if any(peer.role == role for peer in peers.values()):
                    rejection = (1008, "A peer with this room role is already connected")
                elif peer_id in peers:
                    rejection = (1008, "Peer is already connected")
                elif not peers and len(self.rooms) > MAX_ACTIVE_ROOMS:
                    self.rooms.pop(room_id, None)
                    rejection = (1013, "Signaling service is at its active-room limit")
                elif len(peers) >= 2:
                    rejection = (1013, "This prototype supports two peers per room")
        if rejection:
            await websocket.close(code=rejection[0], reason=rejection[1])
            return None

        await websocket.accept()
        slot_taken = False
        async with self.lock:
            peers = self.rooms.setdefault(room_id, {})
            # The slot can be taken while the handshake is in progress.
            if peer_id in peers or len(peers) >= 2 or any(peer.role == role for peer in peers.values()):
                slot_taken = True
                other = None
                peer = None
            else:
                peer = Peer(peer_id=peer_id, role=role, websocket=websocket, message_times=deque())
                peers[peer_id] = peer
                other = next((existing for key, existing in peers.items() if key != peer_id), None)
        if slot_taken or not peer:
            await websocket.close(code=1013, reason="Room filled while joining; retry")
            return None

        try:
            await websocket.send_json(
                {
                    "type": "session.joined",
                    "roomId": room_id,
                    "peerId": peer_id,
                    "role": role,
                    "peerPresent": other is not None,
                }
            )
            if other:
                await other.websocket.send_json({"type": "peer.joined", "peerId": peer_id, "role": role})
        except (RuntimeError, WebSocketDisconnect):
            await self.unregister(room_id, peer_id)
            return None
        return peer

    async def unregister(self, room_id: str, peer_id: str) -> Peer | None:
        async with self.lock:
            peers = self.rooms.get(room_id)
            if not peers:
                return None

            peers.pop(peer_id, None)
            other = next(iter(peers.values()), None)
            if not peers:
                self.rooms.pop(room_id, None)
                return None
            return other

    async def forward(self, room_id: str, sender_id: str, message: dict[str, Any]) -> bool:
        async with self.lock:
            peers = self.rooms.get(room_id, {})
            other = next((peer for peer_id, peer in peers.items() if peer_id != sender_id), None)

        if not other:
            return False

        forwarded = {
            "type": message["type"],
            "roomId": room_id,
            "from": sender_id,
            "payload": message["payload"],
        }
        await other.websocket.send_json(forwarded)
        return True

    async def allow_message(self, room_id: str, peer_id: str) -> bool:
        now = time.monotonic()
        async with self.lock:
            peer = self.rooms.get(room_id, {}).get(peer_id)
            if not peer:
                return False
            while peer.message_times and now - peer.message_times[0] > MESSAGE_WINDOW_SECONDS:
                peer.message_times.popleft()
            if len(peer.message_times) >= MAX_MESSAGES_PER_WINDOW:
                return False
            peer.message_times.append(now)
            return True

    async def is_active(self, room_id: str) -> bool:
        async with self.lock:
            return bool(self.rooms.get(room_id))


rooms = RoomManager()


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/rooms")
async def create_room() -> dict[str, Any]:
    return await rooms.create_room()


@app.post("/rooms/{room_id}/locks")
async def room_locks(room_id: str, request: Request, token: str) -> Any:
    try:
        uuid.UUID(room_id)
    except ValueError:
        return JSONResponse({"error": "invalid_room_id"}, status_code=400)
    peer = await rooms.peer_for_token(room_id, token)
    if not peer:
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    try:
        payload = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid_json"}, status_code=400)
    if not isinstance(payload, dict):
        return JSONResponse({"error": "invalid_lock_request"}, status_code=400)
    action, file_path, owner_id = payload.get("action"), payload.get("path"), payload.get("ownerId")
    if not isinstance(action, str) or not isinstance(file_path, str) or not isinstance(owner_id, str):
        return JSONResponse({"error": "invalid_lock_request"}, status_code=400)
    if owner_id != peer.peer_id:
        return JSONResponse({"error": "peer_identity_mismatch"}, status_code=403)
    clean_path = file_path.replace("\\", "/").removeprefix("./")
    if not clean_path or len(clean_path) > 1024 or clean_path.startswith("/") or any(part in {"", ".."} for part in clean_path.split("/")):
        return JSONResponse({"error": "invalid_path"}, status_code=400)
    request_id = payload.get("requestId") if isinstance(payload.get("requestId"), str) else None
    fencing_token = payload.get("fencingToken") if isinstance(payload.get("fencingToken"), int) else None
    return await rooms.lock_operation(room_id, action, clean_path, owner_id, request_id, fencing_token)


@app.get("/memory/status")
async def memory_status() -> dict[str, bool]:
    return {"enabled": room_memory.enabled}


@app.websocket("/ws/{room_id}")
async def signaling_socket(websocket: WebSocket, room_id: str, peer_id: str, role: str, token: str) -> None:
    try:
        uuid.UUID(room_id)
        uuid.UUID(peer_id)
    except ValueError:
        await websocket.close(code=1008, reason="room_id and peer_id must be UUIDs")
        return
    if role not in {"host", "guest"}:
        await websocket.close(code=1008, reason="role must be host or guest")
        return
    if not await rooms.authorize(room_id, role, token):
        await websocket.close(code=1008, reason="invalid or expired room capability")
        return

    peer = await rooms.register(room_id, peer_id, role, websocket)
    if peer is None:
        return

    try:
        while True:
            raw_message = await websocket.receive_text()
            if len(raw_message.encode("utf-8")) > MAX_MESSAGE_BYTES:
                await websocket.close(code=1009, reason="Signaling message exceeds the size limit")
                break

            if not await rooms.allow_message(room_id, peer_id):
                await websocket.close(code=1013, reason="Signaling rate limit exceeded; reconnect shortly")
                break

            try:
                message = json.loads(raw_message)
            except json.JSONDecodeError:
                await websocket.send_json({"type": "error", "code": "invalid_json"})
                continue

            if (
                not isinstance(message, dict)
                or not isinstance(message.get("type"), str)
                or message.get("type") not in SIGNAL_TYPES
                or not isinstance(message.get("payload"), dict)
            ):
                await websocket.send_json({"type": "error", "code": "invalid_signal_message"})
                continue

            # Keep free-tier hosts from idling an otherwise active room. Heartbeats
            # are deliberately not forwarded to the other peer.
            if message["type"] == "signal.heartbeat":
                continue

            try:
                delivered = await rooms.forward(room_id, peer_id, message)
            except (RuntimeError, WebSocketDisconnect):
                delivered = False
            if not delivered:
                await websocket.send_json({"type": "error", "code": "peer_not_connected"})
    except WebSocketDisconnect:
        pass
    finally:
        other = await rooms.unregister(room_id, peer_id)
        if other:
            try:
                await other.websocket.send_json({"type": "peer.left", "peerId": peer_id})
            except (RuntimeError, WebSocketDisconnect):
                pass


async def require_active_room(room_id: str) -> None:
    try:
        room_memory.room_namespace(room_id)
    except ValueError as error:
        raise ValueError("room_id must be a UUID") from error
    if not await rooms.is_active(room_id):
        raise ValueError("This collaboration room is not currently active.")


# Keep the MCP mount last so the existing signaling and health routes take precedence.
# Localhost keeps the SDK's safe default. Deployments explicitly allowlist their public Host values.
allowed_mcp_hosts = [host.strip().lower() for host in os.environ.get("MCP_ALLOWED_HOSTS", "").split(",") if host.strip()]
render_hostname = os.environ.get("RENDER_EXTERNAL_HOSTNAME", "").strip().lower()
if render_hostname:
    allowed_mcp_hosts.extend([render_hostname, f"{render_hostname}:*"])
mcp_security = TransportSecuritySettings(allowed_hosts=allowed_mcp_hosts) if allowed_mcp_hosts else None
app.mount("/", mcp_server.streamable_http_app(transport_security=mcp_security))
