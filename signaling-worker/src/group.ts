import { Board } from "./board";
export const MAX_MEMBERS = 15;
const MAX_FILES = 10000;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export interface Member {
  peerId: string;
  role: "host" | "guest";
  name: string;
  expiresAt: number;
}
type FileHead = {
  path: string;
  version: string;
  revision: number;
  source: string;
  replica: string | null;
  commit_id: string | null;
}

export const groupError = (error: string, status = 400) => Response.json({error}, {status});
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^(missing|[a-f0-9]{64})$/.test(value);
}
export function groupPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 &&
    value.split("/").every(part => !!part && part !== "." && part !== ".." &&
      !/[\\:*?"<>|\x00-\x1f]/.test(part) && !/[. ]$/.test(part));
}
function key(path: string): string { return path.normalize("NFC").toLowerCase(); }

export async function readGroupBody(request: Request, limit = MAX_MANIFEST_BYTES): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const decoder = new TextDecoder("utf-8", {fatal:true});
  let size = 0, body = "";
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Request too large");
    }
    body += decoder.decode(value, {stream:true});
  }
  return JSON.parse(body + decoder.decode());
}

export class GroupRoom {
  private readonly sql: SqlStorage;
  private readonly board: Board;
  private readonly socketTraffic = new WeakMap<WebSocket,{start:number;count:number}>();
  constructor(private readonly state: DurableObjectState, private readonly hash: (secret: string) => Promise<string>,
    private readonly token: () => string, private readonly promote: (path: string) => unknown) {
    this.sql = state.storage.sql;
    this.board = new Board(this.sql,groupPath);
    this.sql.exec("CREATE TABLE IF NOT EXISTS group_meta (id INTEGER PRIMARY KEY CHECK(id=1), invite TEXT NOT NULL, expiry INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, seeded INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS group_members (peer TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, name TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS group_files (key TEXT PRIMARY KEY, path TEXT NOT NULL, version TEXT NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL, replica TEXT, commit_id TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS group_files_revision ON group_files(revision)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS group_commits (commit_id TEXT PRIMARY KEY, path TEXT NOT NULL, version TEXT NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL, replica TEXT, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS group_commits_expiry ON group_commits(expires)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS group_receipts (request TEXT PRIMARY KEY, path TEXT NOT NULL, version TEXT NOT NULL, peer TEXT NOT NULL, expiry INTEGER NOT NULL)");
  }

  private meta() {
    return this.sql.exec<{invite:string; expiry:number; revision:number; seeded:number}>("SELECT invite, expiry, revision, seeded FROM group_meta WHERE id=1 AND expiry > ?", Date.now()).toArray()[0];
  }

  initialize(host: string, hostHash: string, inviteHash: string, expiry: number): void {
    this.sql.exec("INSERT INTO group_meta(id,invite,expiry) VALUES (1,?,?)", inviteHash, expiry);
    this.sql.exec("INSERT INTO group_members VALUES (?,?,?,?)", host, hostHash, "host", "Room owner");
  }

  async redeem(url: URL, request: Request): Promise<Response> {
    const token = url.searchParams.get("token");
    if (!token || token.length > 128) return groupError("invalid_room_invite",401);
    const inviteHash = await this.hash(token);
    if (inviteHash !== this.meta()?.invite) return groupError("invalid_room_invite",401);
    const input = await readGroupBody(request, 4096).catch(() => undefined);
    if (!record(input)) return groupError("invalid_member");
    const name = typeof input.name === "string" ? input.name.trim().slice(0,64) : "";
    const peerId = crypto.randomUUID(), credential = this.token();
    const hash = await this.hash(credential);
    const meta = this.meta();
    if (!meta || meta.invite !== inviteHash) return groupError("invalid_room_invite",401);
    if (this.sql.exec<{count:number}>("SELECT count(*) AS count FROM group_members").one().count >= MAX_MEMBERS) return groupError("room_full",409);
    this.sql.exec("INSERT INTO group_members VALUES (?,?,?,?)",peerId,hash,"guest",name || "Member");
    return Response.json({peerId, token:credential});
  }

  async member(token: string | null): Promise<Member | undefined> {
    if (!token || token.length > 128) return;
    const hash = await this.hash(token);
    const meta = this.meta();
    if (!meta) return;
    const row = this.sql.exec<{peer:string; role:"host"|"guest"; name:string}>("SELECT peer,role,name FROM group_members WHERE hash = ?",hash).toArray()[0];
    return row && {peerId:row.peer, role:row.role, name:row.name, expiresAt:meta.expiry};
  }

  online(peer: string): boolean {
    return this.state.getWebSockets("group:" + peer).some(socket => socket.readyState === 1);
  }

  private sockets(peer?: string): WebSocket[] {
    return this.state.getWebSockets(peer ? "group:" + peer : "group").filter(socket => socket.readyState === 1);
  }

  private send(socket: WebSocket, message: unknown): void {
    try { socket.send(JSON.stringify(message)); } catch { /* Socket closed during fan-out. */ }
  }

  private broadcast(message: unknown, exclude?: string): void {
    for (const socket of this.sockets()) if (this.attachment(socket)?.peerId !== exclude) this.send(socket, message);
  }

  attachment(socket: WebSocket): Member | undefined {
    const data = socket.deserializeAttachment() as (Member & {group?:boolean}) | null;
    return data?.group ? data : undefined;
  }

  join(member: Member, peer: string | null): Response {
    if (member.peerId !== peer) return groupError("member_identity_mismatch",403);
    for (const socket of this.sockets(member.peerId)) socket.close(4001,"Replaced by a new connection");
    const peers = this.sockets().map(socket => this.attachment(socket))
      .filter((other): other is Member => !!other && other.peerId !== member.peerId)
      .map(({peerId,name,role}) => ({peerId,name,role}));
    const pair = new WebSocketPair();
    pair[1].serializeAttachment({...member,group:true});
    this.state.acceptWebSocket(pair[1],["group","group:" + member.peerId]);
    this.send(pair[1],{type:"group.joined",peers});
    this.broadcast({type:"group.peer",peer:{peerId:member.peerId,name:member.name,role:member.role}},member.peerId);
    return new Response(null,{status:101,webSocket:pair[0]});
  }

  message(socket: WebSocket, member: Member, message: Record<string,unknown>): void {
    if (member.expiresAt <= Date.now()) { socket.close(4003,"Room expired"); return; }
    if (message.type === "signal.heartbeat") return;
    const now = Date.now();
    let rate = this.socketTraffic.get(socket);
    if (!rate || now - rate.start >= 10000) {
      rate = {start:now,count:0};
      this.socketTraffic.set(socket,rate);
    }
    if (++rate.count > 500) return;
    if (message.type === "group.chat" && record(message.payload) &&
        ["chat.part","chat.history.request"].includes(String(message.payload.type))) {
      const event = {type:"group.chat",from:member.peerId,payload:message.payload};
      if (typeof message.to === "string") {
        for (const target of this.sockets(message.to)) this.send(target,event);
      } else this.broadcast(event,member.peerId);
      return;
    }
    if (!["signal.offer","signal.answer","signal.ice_candidate","signal.connect"].includes(String(message.type)) ||
        typeof message.to !== "string" || !UUID.test(message.to) || message.to === member.peerId || !record(message.payload)) return;
    for (const target of this.sockets(message.to)) {
      this.send(target,{type:message.type,from:member.peerId,payload:message.payload});
    }
  }

  close(socket: WebSocket, member: Member): void {
    if (this.sockets(member.peerId).some(connection => connection !== socket)) return;
    this.sql.exec("DELETE FROM lock_waiters WHERE owner_id = ?",member.peerId);
    this.broadcast({type:"group.left",peerId:member.peerId},member.peerId);
  }

  locksChanged(): void {
    // Send the display data once instead of making every open sidebar poll
    // the Worker for each renewal. Never include grant IDs or fencing tokens.
    const now = Date.now();
    const locks = this.sql.exec("SELECT path,owner_id AS ownerId,expires_at AS expiresAt FROM file_locks WHERE expires_at>? ORDER BY path LIMIT 101",now).toArray();
    const waiting = this.sql.exec("SELECT path,owner_id AS ownerId FROM lock_waiters WHERE expires_at>? ORDER BY sequence LIMIT 101",now).toArray();
    const summary = {type:"group.locks",locks,waiting};
    this.broadcast(locks.length>100 || waiting.length>100 || JSON.stringify(summary).length>20000
      ? {type:"group.locks"} : summary);
  }

  expire(): void {
    for (const socket of this.sockets()) socket.close(4003,"Room expired");
    for (const table of ["project_board","group_members","group_files","group_receipts","group_commits","group_meta"]) this.sql.exec("DELETE FROM " + table);
  }

  async workspace(url: URL, request: Request): Promise<Response> {
    const member = await this.member(url.searchParams.get("token"));
    if (!member || !this.online(member.peerId)) return groupError("member_not_connected",403);
    const body = await readGroupBody(request).catch(() => undefined);
    const meta = this.meta();
    if (!meta || !record(body) || !this.online(member.peerId)) return groupError("invalid_room_request");
    if (body.action === "board" || body.action === "task" || body.action === "proposal") {
      if (!meta.seeded) return groupError("workspace_not_ready",409);
      try {
        const result = this.board.request(body,member,meta.revision);
        if (body.action === "task") this.broadcast({type:"group.board"},member.peerId);
        return result;
      } catch (error) {
        return groupError(error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "invalid_task",409);
      }
    }
    if (body.action === "manifest") {
      if (typeof body.after !== "number" || !Number.isSafeInteger(body.after) || body.after < -1) return groupError("invalid_revision");
      const heads = this.sql.exec<FileHead>("SELECT * FROM group_files WHERE revision > ? ORDER BY revision, key",body.after).toArray();
      return Response.json({projects:true,seeded:!!meta.seeded, revision:meta.revision, heads});
    }
    if (body.action === "members") {
      const members = this.sql.exec<{peer:string;role:string;name:string}>("SELECT peer,role,name FROM group_members ORDER BY role DESC,name").toArray();
      return Response.json({members:members.map(row=>({peerId:row.peer,name:row.name,role:row.role,online:this.online(row.peer)}))});
    }
    if (body.action === "revoke") {
      if (member.role !== "host" || typeof body.peerId !== "string" || body.peerId === member.peerId) return groupError("owner_required",403);
      const peer = body.peerId;
      if (!UUID.test(peer) || !this.sql.exec("SELECT 1 FROM group_members WHERE peer=?",peer).toArray().length) return groupError("unknown_member",404);
      const invite = this.token();
      const inviteHash = await this.hash(invite);
      if (!this.meta() || !this.online(member.peerId)) return groupError("owner_required",403);
      this.state.storage.transactionSync(() => {
        this.sql.exec("UPDATE group_meta SET invite = ? WHERE id=1",inviteHash);
        this.sql.exec("DELETE FROM group_members WHERE peer = ?",peer);
        this.board.release(peer);
        this.sql.exec("DELETE FROM lock_waiters WHERE owner_id = ?",peer);
        this.sql.exec("DELETE FROM group_receipts WHERE peer = ?",peer);
        const held = this.sql.exec<{path:string}>("SELECT path FROM file_locks WHERE owner_id=?",peer).toArray();
        this.sql.exec("DELETE FROM file_locks WHERE owner_id=?",peer);
        for (const {path} of held) this.promote(path);
      });
      for (const socket of this.sockets(peer)) socket.close(4003,"Membership revoked");
      this.broadcast({type:"group.board"});
      this.locksChanged();
      return Response.json({ok:true,invite});
    }
    if (body.action === "head") {
      if (!groupPath(body.path)) return groupError("invalid_path");
      const head = this.sql.exec<FileHead>("SELECT * FROM group_files WHERE key = ?",key(body.path)).toArray()[0];
      return Response.json({head:head ?? null});
    }
    if (body.action === "seed") {
      if (member.role !== "host" || meta.seeded) return groupError("cannot_seed_room",409);
      if (!Array.isArray(body.files) || body.files.length > MAX_FILES) return groupError("invalid_manifest");
      const files = new Map<string, [string,string]>();
      for (const entry of body.files) {
        if (!Array.isArray(entry) || entry.length !== 2 || !groupPath(entry[0]) || !isVersion(entry[1]) || entry[1] === "missing" || files.has(key(entry[0]))) return groupError("invalid_manifest_path");
        files.set(key(entry[0]), [entry[0],entry[1]]);
      }
      for (const path of files.keys()) {
        const parts = path.split("/");
        for (let i=1;i<parts.length;i++) if (files.has(parts.slice(0,i).join("/"))) return groupError("conflicting_manifest_paths");
      }
      try {
        this.state.storage.transactionSync(() => {
          if (body.project !== undefined) this.board.seed(body.project,member.peerId);
          for (const [normalized,[path,version]] of files) {
            this.sql.exec("INSERT INTO group_files VALUES (?,?,?,?,?,?,?)",normalized,path,version,1,member.peerId,null,null);
          }
          this.sql.exec("UPDATE group_meta SET seeded=1,revision=1 WHERE id=1");
        });
      } catch { return groupError("invalid_checkpoint"); }
      this.broadcast({type:"group.changed",revision:1},member.peerId);
      return Response.json({ok:true,project:body.project !== undefined});
    }
    if (!meta.seeded || !groupPath(body.path) || !isVersion(body.version) ||
        typeof body.requestId !== "string" || !UUID.test(body.requestId) ||
        typeof body.fence !== "number" || !Number.isSafeInteger(body.fence)) return groupError("invalid_file_request");
    const path = body.path, normalized = key(path), version = body.version, requestId = body.requestId;
    const now = Date.now();
    const head = this.sql.exec<FileHead>("SELECT * FROM group_files WHERE key = ?",normalized).toArray()[0];
    if (body.action === "commit") {
      const previous = this.sql.exec<FileHead>("SELECT * FROM group_commits WHERE commit_id=? AND source=? AND path=? AND version=?",
        requestId,member.peerId,path,version).toArray()[0];
      if (previous) return Response.json({ok:true,head:previous});
    }
    const lock = this.sql.exec<{owner_id:string; expires_at:number}>("SELECT owner_id,expires_at FROM file_locks WHERE path=? AND request_id=? AND fencing_token=? AND expires_at>?",normalized,requestId,body.fence,now).toArray()[0];
    if (!lock) return groupError("stale_lease",409);
    this.sql.exec("DELETE FROM group_receipts WHERE expiry <= ?",now);
    if (body.action === "check_stage") {
      return lock.owner_id !== member.peerId && body.writer === lock.owner_id
        ? Response.json({ok:true}) : groupError("invalid_replica",403);
    }
    if (body.action === "ack") {
      if (lock.owner_id === member.peerId || body.writer !== lock.owner_id) return groupError("invalid_replica",403);
      this.sql.exec("INSERT OR IGNORE INTO group_receipts VALUES (?,?,?,?,?)",requestId,normalized,version,member.peerId,now+60_000);
      const receipt = this.sql.exec<{path:string;version:string;peer:string}>("SELECT path,version,peer FROM group_receipts WHERE request=?",requestId).one();
      return receipt.path === normalized && receipt.version === version ? Response.json({ok:true}) : groupError("receipt_conflict",409);
    }
    if (body.action !== "commit" || lock.owner_id !== member.peerId) return groupError("invalid_writer",403);
    if (body.review !== undefined && (!record(body.review) ||
        !this.board.authorizes(body.review,member,path,body.base,version))) return groupError("task_changed",409);
    if (head && head.path !== path) return groupError("filename_case_conflict",409);
    if ((head?.version ?? "missing") !== body.base) return groupError("stale_base",409);
    if (!head && this.sql.exec<{count:number}>("SELECT count(*) AS count FROM group_files").one().count >= MAX_FILES) {
      return groupError("room_file_limit",409);
    }
    if (version !== "missing" && (!head || head.version === "missing")) {
      const parts = normalized.split("/");
      for (let i=1;i<parts.length;i++) {
        if (this.sql.exec("SELECT 1 FROM group_files WHERE key=? AND version <> 'missing'",parts.slice(0,i).join("/")).toArray().length) return groupError("file_directory_conflict",409);
      }
      if (this.sql.exec("SELECT 1 FROM group_files WHERE key >= ? AND key < ? AND version <> 'missing' LIMIT 1",normalized+"/",normalized+"0").toArray().length) {
        return groupError("file_directory_conflict",409);
      }
    }
    const receipt = this.sql.exec<{peer:string}>("SELECT r.peer FROM group_receipts r JOIN group_members m ON m.peer = r.peer WHERE r.request=? AND r.path=? AND r.version=?",requestId,normalized,version).toArray()[0];
    if (!receipt) return groupError("replica_required",409);
    const revision = meta.revision+1;
    this.state.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO group_files VALUES (?,?,?,?,?,?,?)",normalized,path,version,revision,member.peerId,receipt.peer,requestId);
      this.sql.exec("UPDATE group_meta SET revision=? WHERE id=1",revision);
      this.sql.exec("DELETE FROM group_commits WHERE expires <= ?",now);
      this.sql.exec("INSERT INTO group_commits VALUES (?,?,?,?,?,?,?)",requestId,path,version,revision,member.peerId,receipt.peer,now+5*60_000);
      this.sql.exec("DELETE FROM group_receipts WHERE request=?",requestId);
      this.sql.exec("DELETE FROM file_locks WHERE path=? AND request_id=?",normalized,requestId);
      this.promote(normalized);
    });
    this.broadcast({type:"group.changed",revision},member.peerId);
    this.locksChanged();
    return Response.json({ok:true,head:{path,version,revision,source:member.peerId,replica:receipt.peer,commit_id:requestId}});
  }
}
