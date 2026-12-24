import { DurableObject } from "cloudflare:workers";
import { GroupRoom, groupPath, readGroupBody } from "./group";

type RoomCredential = {
  role: string;
  token_hash: string;
  expires_at: number;
}

type MemoryRow = {
  note: string;
  agent_id: string;
}

type LockRow = {
  path: string;
  owner_id: string;
  request_id: string;
  expires_at: number;
  fencing_token: number;
}

type WaiterRow = {
  path: string;
  owner_id: string;
  request_id: string;
  expires_at: number;
}

interface PeerAttachment {
  role: "host" | "guest";
  peerId: string;
}

const MAX_SIGNAL_BYTES = 64 * 1024;
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 30_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({status:"ok",protocol:3,projects:true});
    }
    if (url.pathname === "/memory/status" && request.method === "GET") {
      return Response.json({ enabled: true });
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      return handleMcp(request, env);
    }

    const lockMatch = url.pathname.match(/^\/rooms\/([0-9a-f-]{36})\/locks$/i);
    if (lockMatch && request.method === "POST") {
      const roomId = lockMatch[1].toLowerCase();
      return roomStub(env, roomId).fetch(new Request(`https://room.internal/locks${url.search}`, request));
    }

    const groupMatch = url.pathname.match(/^\/rooms\/([0-9a-f-]{36})\/(members|workspace)$/i);
    if (groupMatch && request.method === "POST") {
      return roomStub(env, groupMatch[1].toLowerCase()).fetch(new Request(
        `https://room.internal/${groupMatch[2]}${url.search}`, request));
    }

    if (url.pathname === "/rooms" && request.method === "POST") {
      const clientAddress = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const limiter = await roomStub(env, "__global_room_creation_limiter_v1__").fetch(new Request("https://room.internal/limit-create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ipHash: await sha256(clientAddress) })
      })).catch(() => undefined);
      if (!limiter?.ok) return Response.json({ error: "room_creation_limiter_unavailable" }, { status: 503 });
      const limit = await limiter.json() as { allowed?: boolean };
      if (limit.allowed !== true) return Response.json({ error: "room_creation_rate_limited" }, { status: 429 });

      const roomId = crypto.randomUUID();
      const hostToken = randomToken();
      const guestToken = randomToken();
      const expiresAt = Date.now() + ROOM_TTL_MS;
      const hostPeerId = url.searchParams.get("mode") === "group" ? crypto.randomUUID() : undefined;
      const result = await roomStub(env, roomId).fetch(new Request("https://room.internal/initialize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expiresAt, hostPeerId,
          credentials: [
            { role: "host", tokenHash: await sha256(hostToken) },
            { role: "guest", tokenHash: await sha256(guestToken) }
          ]
        })
      }));
      if (!result.ok) return Response.json({ error: "room_creation_failed" }, { status: 503 });
      return Response.json({ roomId, hostToken, guestToken, expiresAt, ...(hostPeerId ? {mode:"group",hostPeerId} : {}) });
    }

    const wsMatch = url.pathname.match(/^\/ws\/([0-9a-f-]{36})$/i);
    if (wsMatch && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const roomId = wsMatch[1].toLowerCase();
      return roomStub(env, roomId).fetch(new Request(`https://room.internal/ws${url.search}`, request));
    }
    return new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;

function roomStub(env: Env, roomId: string): DurableObjectStub<RoomDurableObject> {
  return env.ROOMS.get(env.ROOMS.idFromName(roomId));
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  let rpc: unknown;
  try {
    rpc = await readGroupBody(request,64*1024);
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  if (!isRecord(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }, { status: 400 });
  }
  if (rpc.method === "notifications/initialized" || rpc.id === undefined) return new Response(null, { status: 202 });
  if (rpc.method === "initialize") {
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {
      protocolVersion: "2025-03-26",
      instructions: "At the start of a task, search room memory for relevant handoffs. Before editing, check for related work. Save concise decisions and handoffs after meaningful progress. The connection supplies the room automatically. Never share credentials or full transcripts.",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-collab-room-memory", version: "0.1.0" }
    } });
  }
  if (rpc.method === "tools/list") {
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [
      { name: "search_room_memory", description: "Search for relevant decisions and handoffs before starting or editing. The connection selects the room.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
      { name: "save_room_memory", description: "Save a concise decision, discovery, constraint, or handoff after meaningful progress. The connection selects the room.", inputSchema: { type: "object", properties: { note: { type: "string" }, agent_id: { type: "string" } }, required: ["note"] } }
    ] } });
  }
  if (rpc.method !== "tools/call" || !isRecord(rpc.params) || !isRecord(rpc.params.arguments)) {
    return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }, { status: 404 });
  }
  const args = rpc.params.arguments;
  const connectionUrl = new URL(request.url);
  // The endpoint is room-scoped. Accept legacy room_id only when it matches.
  const roomId = connectionUrl.searchParams.get("room_id") ?? (typeof args.room_id === "string" ? args.room_id : null);
  const token = connectionUrl.searchParams.get("token");
  if (!isUuid(roomId) || !token || (args.room_id !== undefined && args.room_id !== roomId)) {
    return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32001, message: "Missing room credentials" } }, { status: 401 });
  }
  const stub = roomStub(env, roomId);
  const response = await stub.fetch(new Request(`https://room.internal/mcp?token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...rpc, params: { ...rpc.params, arguments: { ...args, room_id: roomId } } })
  }));
  const body = await response.json();
  return Response.json(body, { status: response.status });
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export class RoomDurableObject extends DurableObject<Env> {
  private readonly group: GroupRoom;
  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    const storage = state.storage;
    this.group = new GroupRoom(state,sha256,randomToken,path => this.promoteNext(path));
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS room_credentials (
      role TEXT PRIMARY KEY CHECK (role IN ('host', 'guest')),
      token_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    storage.sql.exec("CREATE TABLE IF NOT EXISTS room_peers (role TEXT PRIMARY KEY, peer_id TEXT NOT NULL)");
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS room_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    storage.sql.exec("CREATE INDEX IF NOT EXISTS room_memory_created ON room_memory(created_at)");
    storage.sql.exec("CREATE TABLE IF NOT EXISTS memory_rate (window_start INTEGER PRIMARY KEY, operation_count INTEGER NOT NULL)");
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS file_locks (
      path TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      fencing_token INTEGER NOT NULL
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS lock_waiters (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    storage.sql.exec("CREATE INDEX IF NOT EXISTS lock_waiters_path_order ON lock_waiters(path, sequence)");
    storage.sql.exec("CREATE TABLE IF NOT EXISTS lock_counter (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), value INTEGER NOT NULL)");
    storage.sql.exec("INSERT OR IGNORE INTO lock_counter(singleton, value) VALUES (1, 0)");
    storage.sql.exec("CREATE TABLE IF NOT EXISTS create_ip_rate (ip_hash TEXT PRIMARY KEY, window_start INTEGER NOT NULL, request_count INTEGER NOT NULL)");
    storage.sql.exec("CREATE TABLE IF NOT EXISTS create_global_rate (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), window_start INTEGER NOT NULL, request_count INTEGER NOT NULL)");
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/limit-create" && request.method === "POST") return this.limitCreate(request);
    if (url.pathname === "/initialize" && request.method === "POST") return this.initialize(request);
    if (url.pathname === "/mcp" && request.method === "POST") return this.memoryTool(url, request);
    if (url.pathname === "/locks" && request.method === "POST") return this.lockRequest(url, request);
    if (url.pathname === "/members" && request.method === "POST") return this.group.redeem(url,request);
    if (url.pathname === "/workspace" && request.method === "POST") return this.group.workspace(url,request);
    if (url.pathname === "/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") return this.join(url);
    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM room_credentials WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM room_memory WHERE created_at < ?", now - 180 * 24 * 60 * 60 * 1000);
    this.ctx.storage.sql.exec("DELETE FROM memory_rate WHERE window_start < ?", now - 60_000);
    const expired = this.ctx.storage.sql.exec<{ path: string }>("SELECT path FROM file_locks WHERE expires_at <= ?", now).toArray();
    this.ctx.storage.sql.exec("DELETE FROM lock_waiters WHERE expires_at <= ?", now);
    for (const item of expired) {
      this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE path = ? AND expires_at <= ?", item.path, now);
      this.promoteNext(item.path);
    }
    if (expired.length) this.group.locksChanged();
    if (!this.ctx.storage.sql.exec("SELECT role FROM room_credentials LIMIT 1").toArray().length) {
      this.ctx.storage.sql.exec("DELETE FROM lock_waiters");
      this.ctx.storage.sql.exec("DELETE FROM file_locks");
      this.ctx.storage.sql.exec("DELETE FROM room_memory");
      this.group.expire();
      return;
    }
    await this.scheduleAlarm();
  }

  private async initialize(request: Request): Promise<Response> {
    const input = await request.json() as {
      expiresAt?: number;
      hostPeerId?: string;
      credentials?: Array<{ role?: string; tokenHash?: string }>;
    };
    if (typeof input.expiresAt !== "number" || !Number.isSafeInteger(input.expiresAt) || !Array.isArray(input.credentials) || input.credentials.length !== 2) {
      return Response.json({ error: "invalid_room" }, { status: 400 });
    }
    const roles = new Set(input.credentials.map(item => item.role));
    if (!roles.has("host") || !roles.has("guest") || input.credentials.some(item => !/^[a-f0-9]{64}$/.test(item.tokenHash ?? ""))) {
      return Response.json({ error: "invalid_room" }, { status: 400 });
    }
    this.ctx.storage.sql.exec("DELETE FROM room_credentials");
    this.ctx.storage.sql.exec("DELETE FROM room_peers");
    for (const credential of input.credentials) {
      this.ctx.storage.sql.exec(
        "INSERT INTO room_credentials(role, token_hash, expires_at) VALUES (?, ?, ?)",
        credential.role,
        credential.tokenHash,
        input.expiresAt
      );
    }
    if (isUuid(input.hostPeerId ?? null)) {
      const hostHash = input.credentials.find(item => item.role === "host")!.tokenHash!;
      const inviteHash = input.credentials.find(item => item.role === "guest")!.tokenHash!;
      this.group.initialize(input.hostPeerId!,hostHash,inviteHash,input.expiresAt);
      // Keep an expiry record for the existing alarm without accepting legacy credentials.
      this.ctx.storage.sql.exec("UPDATE room_credentials SET token_hash = ''");
    }
    await this.ctx.storage.setAlarm(input.expiresAt);
    return Response.json({ ok: true });
  }

  private async limitCreate(request: Request): Promise<Response> {
    const input = await request.json() as { ipHash?: unknown };
    if (typeof input.ipHash !== "string" || !/^[a-f0-9]{64}$/.test(input.ipHash)) {
      return Response.json({ error: "invalid_rate_key" }, { status: 400 });
    }
    const now = Date.now();
    const ipWindow = Math.floor(now / (10 * 60_000)) * (10 * 60_000);
    const globalWindow = Math.floor(now / (60 * 60_000)) * (60 * 60_000);
    this.ctx.storage.sql.exec("DELETE FROM create_ip_rate WHERE window_start < ?", now - 24 * 60 * 60_000);
    const ipRate = this.ctx.storage.sql.exec<{ window_start: number; request_count: number }>("SELECT window_start, request_count FROM create_ip_rate WHERE ip_hash = ?", input.ipHash).toArray()[0];
    if (ipRate?.window_start === ipWindow && ipRate.request_count >= 5) return Response.json({ allowed: false });
    if (ipRate?.window_start === ipWindow) {
      this.ctx.storage.sql.exec("UPDATE create_ip_rate SET request_count = request_count + 1 WHERE ip_hash = ?", input.ipHash);
    } else {
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO create_ip_rate(ip_hash, window_start, request_count) VALUES (?, ?, 1)", input.ipHash, ipWindow);
    }
    const globalRate = this.ctx.storage.sql.exec<{ window_start: number; request_count: number }>("SELECT window_start, request_count FROM create_global_rate WHERE singleton = 1").toArray()[0];
    if (globalRate?.window_start === globalWindow && globalRate.request_count >= 1000) return Response.json({ allowed: false });
    if (globalRate?.window_start === globalWindow) {
      this.ctx.storage.sql.exec("UPDATE create_global_rate SET request_count = request_count + 1 WHERE singleton = 1");
    } else {
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO create_global_rate(singleton, window_start, request_count) VALUES (1, ?, 1)", globalWindow);
    }
    const rows = this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM create_ip_rate").toArray()[0]?.count ?? 0;
    if (rows > 10_000) this.ctx.storage.sql.exec("DELETE FROM create_ip_rate WHERE ip_hash IN (SELECT ip_hash FROM create_ip_rate ORDER BY window_start ASC LIMIT ?)", rows - 10_000);
    return Response.json({ allowed: true });
  }

  private async join(url: URL): Promise<Response> {
    const role = url.searchParams.get("role");
    const peerId = url.searchParams.get("peer_id");
    const token = url.searchParams.get("token");
    if (url.searchParams.get("mode") === "group") {
      const member = await this.group.member(token);
      return member ? this.group.join(member,peerId) : new Response("Invalid room membership", {status:401});
    }
    if ((role !== "host" && role !== "guest") || !isUuid(peerId) || !token || token.length > 128) {
      return new Response("Invalid room credentials", { status: 401 });
    }
    const credential = this.ctx.storage.sql.exec<RoomCredential>(
      "SELECT token_hash, expires_at FROM room_credentials WHERE role = ?",
      role
    ).toArray()[0];
    if (!credential || credential.expires_at <= Date.now() || !constantTimeEqual(credential.token_hash, await sha256(token))) {
      return new Response("Invalid or expired room credentials", { status: 401 });
    }
    if (this.ctx.getWebSockets(role).length) return new Response("Peer role is already connected", { status: 409 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1] ;
    const otherRole = role === "host" ? "guest" : "host";
    const other = this.ctx.getWebSockets(otherRole)[0];
    server.serializeAttachment({ role, peerId } satisfies PeerAttachment);
    this.ctx.acceptWebSocket(server, [role]);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO room_peers(role, peer_id) VALUES (?, ?)", role, peerId);
    server.send(JSON.stringify({ type: "session.joined", peerPresent: Boolean(other) }));
    if (other) other.send(JSON.stringify({ type: "peer.joined", peerId, role }));
    return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
  }

  private async memoryTool(url: URL, request: Request): Promise<Response> {
    const token = url.searchParams.get("token");
    const role = token ? await this.authorizeRole(token) : undefined;
    const member = role ? undefined : await this.group.member(token);
    if (!(role && this.activePeerId(role)) && !(member && this.group.online(member.peerId))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const rpc = await request.json() as { id?: unknown; method?: unknown; params?: unknown };
    if (rpc.method !== "tools/call" || !isRecord(rpc.params) || typeof rpc.params.name !== "string" || !isRecord(rpc.params.arguments)) {
      return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32600, message: "Invalid tool call" } }, { status: 400 });
    }
    if (!this.allowMemoryOperation()) {
      return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, result: toolResult("Memory operation limit reached; retry shortly.", true) }, { status: 429 });
    }
    const args = rpc.params.arguments;
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM room_memory WHERE created_at < ?", now - 180 * 24 * 60 * 60 * 1000);
    let output: string;
    if (rpc.params.name === "save_room_memory") {
      if (typeof args.note !== "string" || !args.note.trim() || args.note.length > 2000 || new TextEncoder().encode(args.note).byteLength > 8192) {
        output = "A memory note must contain 1 to 2,000 characters.";
      } else {
        const count = this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM room_memory").toArray()[0]?.count ?? 0;
        if (count >= 1000) {
          this.ctx.storage.sql.exec("DELETE FROM room_memory WHERE id = (SELECT id FROM room_memory ORDER BY created_at ASC, id ASC LIMIT 1)");
        }
        const agentId = typeof args.agent_id === "string" ? args.agent_id.slice(0, 128) : "agent";
        this.ctx.storage.sql.exec("INSERT INTO room_memory(note, agent_id, created_at) VALUES (?, ?, ?)", args.note.trim(), agentId, now);
        output = "Saved to shared room memory.";
      }
    } else if (rpc.params.name === "search_room_memory") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query || query.length > 256) output = "Search query must contain 1 to 256 characters.";
      else {
        const rows = this.ctx.storage.sql.exec<MemoryRow>(
          "SELECT note, agent_id FROM room_memory WHERE instr(lower(note), lower(?)) > 0 ORDER BY created_at DESC, id DESC LIMIT 10",
          query
        ).toArray();
        output = rows.length ? rows.map((row: MemoryRow) => `- [${row.agent_id}] ${row.note}`).join("\n") : "No shared room memory matches that query.";
      }
    } else {
      return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32602, message: "Unknown tool" } }, { status: 400 });
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, result: toolResult(output) });
  }

  private async authorizeRole(token: string): Promise<"host" | "guest" | undefined> {
    const tokenHash = await sha256(token);
    const rows = this.ctx.storage.sql.exec<RoomCredential>("SELECT role, token_hash, expires_at FROM room_credentials").toArray();
    const match = rows.find((row: RoomCredential) => row.expires_at > Date.now() && constantTimeEqual(row.token_hash, tokenHash));
    return match?.role === "host" || match?.role === "guest" ? match.role : undefined;
  }

  private activePeerId(role: string): string | undefined {
    return this.ctx.storage.sql.exec<{ peer_id: string }>("SELECT peer_id FROM room_peers WHERE role = ?", role).toArray()[0]?.peer_id;
  }

  private async lockRequest(url: URL, request: Request): Promise<Response> {
    const token = url.searchParams.get("token");
    const role = token ? await this.authorizeRole(token) : undefined;
    const member = role ? undefined : await this.group.member(token);
    if (!role && !member) return Response.json({ error: "unauthorized" }, { status: 401 });
    const activePeerId = role ? this.activePeerId(role) : member && this.group.online(member.peerId) ? member.peerId : undefined;
    if (!activePeerId) return Response.json({ error: "peer_not_connected" }, { status: 409 });
    let input: unknown;
    try { input = await readGroupBody(request,16*1024); } catch { return Response.json({ error: "invalid_json" }, { status: 400 }); }
    if (!isRecord(input) || typeof input.action !== "string" || typeof input.path !== "string" ||
        !normalizeLockPath(input.path) || typeof input.ownerId !== "string" || !isUuid(input.ownerId)) {
      return Response.json({ error: "invalid_lock_request" }, { status: 400 });
    }
    if (member && !groupPath(input.path)) return Response.json({error:"invalid_path"}, {status:400});
    if (member && !this.group.online(member.peerId)) return Response.json({error:"peer_not_connected"}, {status:409});
    const path = member ? input.path.normalize("NFC").toLowerCase() : normalizeLockPath(input.path)!;
    const ownerId = input.ownerId;
    if (ownerId !== activePeerId) return Response.json({ error: "peer_identity_mismatch" }, { status: 403 });
    const now = Date.now();
    this.expireLockIfNeeded(path, now);

    if (input.action === "acquire" || input.action === "poll") {
      if (typeof input.requestId !== "string" || !isUuid(input.requestId)) return Response.json({ error: "invalid_request_id" }, { status: 400 });
      let lock: LockRow | undefined = this.ctx.storage.sql.exec<LockRow>("SELECT * FROM file_locks WHERE path = ?", path).toArray()[0];
      if (input.action === "acquire" && (member ? lock?.request_id !== input.requestId : lock?.owner_id !== ownerId)) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO lock_waiters(path, owner_id, request_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", path, ownerId, input.requestId, now, now + 120_000);
        if (!lock) lock = this.promoteNext(path);
        if (member) this.group.locksChanged();
      }
      await this.scheduleAlarm();
      if (lock?.owner_id === ownerId && lock.request_id === input.requestId) {
        return Response.json({ status: "acquired", lock: toFileLock(lock) });
      }
      if (!member && lock?.owner_id === ownerId) return Response.json({ status: "acquired", lock: toFileLock(lock) });
      return Response.json({ status: "waiting", lock: lock ? toFileLock(lock) : null });
    }

    if (input.action === "renew" || input.action === "release") {
      if (!Number.isSafeInteger(input.fencingToken)) return Response.json({ error: "invalid_fencing_token" }, { status: 400 });
      const fencingToken = input.fencingToken as number;
      const lock = this.ctx.storage.sql.exec<LockRow>("SELECT * FROM file_locks WHERE path = ? AND owner_id = ? AND fencing_token = ?", path, ownerId, fencingToken).toArray()[0];
      if (!lock || lock.expires_at <= now) return Response.json({ status: "stale" }, { status: 409 });
      if (input.action === "renew") {
        this.ctx.storage.sql.exec("UPDATE file_locks SET expires_at = ? WHERE path = ? AND fencing_token = ?", now + LOCK_TTL_MS, path, fencingToken);
        if (member) this.group.locksChanged();
        const renewed = { ...lock, expires_at: now + LOCK_TTL_MS };
        await this.scheduleAlarm();
        return Response.json({ status: "renewed", lock: toFileLock(renewed) });
      }
      this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE path = ? AND fencing_token = ?", path, fencingToken);
      const next = this.promoteNext(path);
      if (member) this.group.locksChanged();
      await this.scheduleAlarm();
      return Response.json({ status: "released", next: next ? toFileLock(next) : null });
    }

    if (input.action === "validate") {
      if (!Number.isSafeInteger(input.fencingToken)) return Response.json({ valid: false }, { status: 400 });
      const lock = this.ctx.storage.sql.exec<LockRow>("SELECT * FROM file_locks WHERE path = ? AND owner_id = ? AND fencing_token = ? AND expires_at > ?", path, ownerId, input.fencingToken, now).toArray()[0];
      return Response.json({ valid: Boolean(lock) });
    }

    if (input.action === "cancel") {
      if (typeof input.requestId !== "string" || !isUuid(input.requestId)) return Response.json({ error: "invalid_request_id" }, { status: 400 });
      this.ctx.storage.sql.exec("DELETE FROM lock_waiters WHERE path = ? AND owner_id = ? AND request_id = ?", path, ownerId, input.requestId);
      if (member) this.group.locksChanged();
      return Response.json({ status: "cancelled" });
    }

    if (input.action === "list") {
      const locks = this.ctx.storage.sql.exec<LockRow>("SELECT * FROM file_locks WHERE expires_at > ? ORDER BY path", now).toArray().map(toFileLock);
      const waiting = member ? this.ctx.storage.sql.exec<{path:string;ownerId:string}>(
        "SELECT path,owner_id AS ownerId FROM lock_waiters WHERE expires_at > ? ORDER BY sequence",now).toArray() : [];
      return Response.json({ locks, waiting });
    }
    return Response.json({ error: "unknown_action" }, { status: 400 });
  }

  private expireLockIfNeeded(path: string, now: number): void {
    const lock = this.ctx.storage.sql.exec<LockRow>("SELECT * FROM file_locks WHERE path = ?", path).toArray()[0];
    if (lock && lock.expires_at <= now) {
      this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE path = ? AND expires_at <= ?", path, now);
      this.promoteNext(path);
    }
  }

  private promoteNext(path: string): LockRow | undefined {
    if (this.ctx.storage.sql.exec<LockRow>("SELECT * FROM file_locks WHERE path = ?", path).toArray()[0]) return undefined;
    this.ctx.storage.sql.exec("DELETE FROM lock_waiters WHERE expires_at <= ?", Date.now());
    const next = this.ctx.storage.sql.exec<WaiterRow>("SELECT path, owner_id, request_id, expires_at FROM lock_waiters WHERE path = ? ORDER BY sequence LIMIT 1", path).toArray()[0];
    if (!next) return undefined;
    this.ctx.storage.sql.exec("DELETE FROM lock_waiters WHERE request_id = ?", next.request_id);
    this.ctx.storage.sql.exec("UPDATE lock_counter SET value = value + 1 WHERE singleton = 1");
    const fencingToken = this.ctx.storage.sql.exec<{ value: number }>("SELECT value FROM lock_counter WHERE singleton = 1").toArray()[0].value;
    const expiresAt = Date.now() + LOCK_TTL_MS;
    this.ctx.storage.sql.exec("INSERT INTO file_locks(path, owner_id, request_id, expires_at, fencing_token) VALUES (?, ?, ?, ?, ?)", path, next.owner_id, next.request_id, expiresAt, fencingToken);
    return { path, owner_id: next.owner_id, request_id: next.request_id, expires_at: expiresAt, fencing_token: fencingToken };
  }

  private async scheduleAlarm(): Promise<void> {
    const credentialExpiry = this.ctx.storage.sql.exec<{ expiry: number }>("SELECT MIN(expires_at) AS expiry FROM room_credentials").toArray()[0]?.expiry;
    const lockExpiry = this.ctx.storage.sql.exec<{ expiry: number }>("SELECT MIN(expires_at) AS expiry FROM file_locks").toArray()[0]?.expiry;
    const waiterExpiry = this.ctx.storage.sql.exec<{ expiry: number }>("SELECT MIN(expires_at) AS expiry FROM lock_waiters").toArray()[0]?.expiry;
    const expiries = [credentialExpiry, lockExpiry, waiterExpiry].filter((value): value is number => typeof value === "number");
    if (expiries.length) await this.ctx.storage.setAlarm(Math.min(...expiries));
  }

  private allowMemoryOperation(): boolean {
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    const current = this.ctx.storage.sql.exec<{ operation_count: number }>("SELECT operation_count FROM memory_rate WHERE window_start = ?", windowStart).toArray()[0];
    if (current && current.operation_count >= 60) return false;
    if (current) this.ctx.storage.sql.exec("UPDATE memory_rate SET operation_count = operation_count + 1 WHERE window_start = ?", windowStart);
    else this.ctx.storage.sql.exec("INSERT INTO memory_rate(window_start, operation_count) VALUES (?, 1)", windowStart);
    return true;
  }

  webSocketMessage(socketValue: WebSocket, data: string | ArrayBuffer): void {
    const socket = socketValue ;
    if ((typeof data==="string" ? data.length : data.byteLength)>MAX_SIGNAL_BYTES) {
      socket.close(1009,"Signaling message too large");
      return;
    }
    const payload = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (new TextEncoder().encode(payload).byteLength > MAX_SIGNAL_BYTES) {
      socket.close(1009, "Signaling message too large");
      return;
    }
    let message: { type?: unknown; payload?: unknown };
    try {
      message = JSON.parse(payload);
    } catch {
      socket.send(JSON.stringify({ type: "error", code: "invalid_json" }));
      return;
    }
    const groupMember = this.group.attachment(socket);
    if (groupMember) {
      if (isRecord(message)) this.group.message(socket,groupMember,message);
      return;
    }
    if (!isRecord(message) || !isRecord(message.payload) || typeof message.type !== "string" || !["signal.offer", "signal.answer", "signal.ice_candidate", "signal.heartbeat"].includes(message.type)) {
      socket.send(JSON.stringify({ type: "error", code: "invalid_signal_message" }));
      return;
    }
    if (message.type === "signal.heartbeat") return;

    const attachment = socket.deserializeAttachment() as PeerAttachment | null;
    if (!attachment || !isRecord(attachment) || (attachment.role !== "host" && attachment.role !== "guest") || typeof attachment.peerId !== "string") {
      socket.close(1011, "Invalid peer state");
      return;
    }
    const otherRole = attachment.role === "host" ? "guest" : "host";
    const other = this.ctx.getWebSockets(otherRole)[0];
    if (other) other.send(JSON.stringify({ type: message.type, from: attachment.peerId, payload: message.payload }));
    else socket.send(JSON.stringify({ type: "error", code: "peer_not_connected" }));
  }

  webSocketClose(socketValue: WebSocket): void {
    const groupMember = this.group.attachment(socketValue);
    if (groupMember) { this.group.close(socketValue,groupMember); return; }
    const attachment = (socketValue ).deserializeAttachment() as PeerAttachment | null;
    if (!attachment || (attachment.role !== "host" && attachment.role !== "guest")) return;
    this.ctx.storage.sql.exec("DELETE FROM room_peers WHERE role = ? AND peer_id = ?", attachment.role, attachment.peerId);
    const otherRole = attachment.role === "host" ? "guest" : "host";
    const other = this.ctx.getWebSockets(otherRole)[0];
    if (other) other.send(JSON.stringify({ type: "peer.left", peerId: attachment.peerId }));
  }

  webSocketError(socket: WebSocket): void {
    this.webSocketClose(socket);
  }
}

function isUuid(value: string | null): value is string {
  return Boolean(value && UUID_PATTERN.test(value));
}

function normalizeLockPath(value: string): string | undefined {
  const path = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || path.length > 1024 || path.startsWith("/") || path.split("/").some(part => !part || part === "..")) return undefined;
  return path;
}

function toFileLock(lock: LockRow): { path: string; ownerId: string; requestId: string; expiresAt: number; fencingToken: number } {
  return { path: lock.path, ownerId: lock.owner_id, requestId: lock.request_id, expiresAt: lock.expires_at, fencingToken: lock.fencing_token };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolResult(text: string, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: true } {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}
