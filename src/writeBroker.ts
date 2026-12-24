import type { ReviewRef } from "./projectState";
import type { Draft } from "./draft";
import * as http from "node:http";
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { AgentId } from "./agentBridge";
import { FileLock, FileLockManager } from "./locks";
import { WorkspaceSync, validPath, snapshot } from "./workspaceSync";

type Lease = {
  owner: string; token: string; lock: FileLock; expires: number;
  base?: string; source?: string | null; staged?: string | null; busy: boolean;
};
const LEASE_MS = 30_000;
type ManagedAgent = {
  signal:AbortSignal;
  activity(message:string):void;
  canParallelize?():boolean;
  approve(file:string, content:string | null):Promise<boolean>;
  confirmed(file:string, content:string | null):Promise<void>;
  acquiring:boolean;
  draft?:Draft;
  label?:string;
};
const readTool = { name: "read_locked_file", description: "Read the latest file after acquiring its lock.", inputSchema: { type: "object", properties: { path: { type: "string" }, lease: { type: "string" } }, required: ["path", "lease"] } };
const releaseTool = { name: "release_file_lock", description: "Release the lock. If a change is staged, save it first and wait for confirmation.", inputSchema: { type: "object", properties: { path: { type: "string" }, lease: { type: "string" } }, required: ["path", "lease"] } };
const tools = [
  { name: "acquire_file_lock", description: "Wait for exclusive access before editing. Read the file after acquiring.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  readTool,
  { name: "write_locked_file", description: "Stage UTF-8 content after a locked read. Call release_file_lock to publish and confirm.", inputSchema: { type: "object", properties: { path: { type: "string" }, lease: { type: "string" }, content: { type: ["string","null"], description:"Supply null to delete a file the user asked to remove." } }, required: ["path", "lease", "content"] } },
  releaseTool
];

const managedTools = [
  {name:"create_files",description:"Create 1–6 independent new text files. Each gets its own exclusive lock, missing-file check, approval and release. If one fails, check completed paths before retrying. Never overwrites.",
    inputSchema:{type:"object",required:["files"],properties:{files:{type:"array",minItems:1,maxItems:6,
      items:{type:"object",required:["path","content"],properties:{path:{type:"string"},content:{type:"string"}}}}}}},
  {name:"acquire_file_lock",description:"Lock one existing path. Set read=true to also receive the latest content and lease in this call.",
    inputSchema:{type:"object",required:["path"],properties:{path:{type:"string"},read:{type:"boolean"}}}},
  readTool,
  {name:"write_locked_file",description:"After a locked read, supply full content or a unique exact find string and its replacement in content. Set release=true to save and unlock now. Null content deletes the file.",
    inputSchema:{type:"object",required:["path","lease","content"],properties:{path:{type:"string"},lease:{type:"string"},
      content:{type:["string","null"]},find:{type:"string"},release:{type:"boolean"}}}},
  releaseTool
];

function replaceOnce(source:string|null|undefined, find:unknown, content:string|null):string {
  if (!source || typeof find !== "string" || !find || content === null) throw new Error("Supply an exact nonempty find string and replacement.");
  const at = source.indexOf(find);
  if (at < 0 || at !== source.lastIndexOf(find)) throw new Error("Find must match exactly once. Retry with more context or supply full content.");
  return source.slice(0,at) + content + source.slice(at+find.length);
}

/** Local MCP endpoint. Each configured agent gets a separate capability URL. */
export class WriteBroker {
  private server?: http.Server;
  private port = 0;
  private readonly capabilities = new Map<string, string>();
  private readonly managed = new Map<string,ManagedAgent>();
  private readonly leases = new Map<string, Lease>();
  private readonly queues = new Map<string, {owner:string}[]>();
  private readonly closing = new AbortController();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly locks: FileLockManager, private readonly sync: WorkspaceSync,
    private readonly memoryEndpoint: string,private readonly locksChanged?:()=>void) {}

  get localWaiting() {
    return [...this.queues].flatMap(([path,queue])=>
      queue.slice(this.leases.has(path) ? 0 : 1).map(ticket=>({path,label:this.agentName(ticket.owner)})));
  }

  holder(file:string) {
    for (const [name,lease] of this.leases) {
      if (name.normalize().toLowerCase()===file.normalize().toLowerCase()) return this.agentName(lease.owner);
    }
  }

  private agentName(owner:string) {
    return this.managed.get(owner)?.label ?? owner.slice(0,8);
  }

  async start(agents: readonly AgentId[]): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || vscode.workspace.workspaceFolders?.length !== 1) throw new Error("Open one workspace folder.");
    if (!vscode.workspace.isTrusted) throw new Error("A trusted workspace is required.");
    for (const agent of agents) this.capabilities.set(agent, randomBytes(32).toString("hex"));
    this.timer = setInterval(() => {
      for (const [file, lease] of this.leases) {
        if (!lease.busy && lease.expires <= Date.now()) void this.drop(file, lease).catch(() => {});
      }
    }, 500);
    if (!agents.length && !this.sync.groupRoom) return;
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", resolve);
    });
    this.port = (this.server.address() as { port: number }).port;
  }

  endpoint(agent: string, roomId: string): string {
    const token = this.capabilities.get(agent);
    if (!token) throw new Error("Agent is not configured.");
    return `http://127.0.0.1:${this.port}/mcp/${token}?room_id=${encodeURIComponent(roomId)}`;
  }

  beginManaged(owner:string, callbacks:Omit<ManagedAgent,"signal"|"acquiring">, signal:AbortSignal):{url:string; invoke(name:string,args:Record<string,unknown>):Promise<string>; close():Promise<void>} {
    if (!this.port || !this.sync.groupRoom) throw new Error("Room edit tools are not ready.");
    const controller = new AbortController();
    this.capabilities.set(owner,randomBytes(32).toString("hex"));
    const active = {...callbacks,signal:AbortSignal.any([signal,this.signal,controller.signal]),acquiring:false};
    this.managed.set(owner,active);
    return {
      url:this.endpoint(owner,""),
      invoke:(name,args)=>this.call(owner,name,args,active.signal),
      close:async () => {
        controller.abort();
        this.capabilities.delete(owner);
        this.managed.delete(owner);
        for (const [file,lease] of this.leases) {
          if (lease.owner === owner && !lease.busy) await this.drop(file,lease).catch(()=>undefined);
        }
      }
    };
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.closing.abort();
    for (const lease of this.leases.values()) this.locks.abandon(lease.lock);
    this.leases.clear();
    this.capabilities.clear();
    this.managed.clear();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
      if (req.headers.host !== `127.0.0.1:${this.port}` || req.headers.origin) {
        reply(403, { error: "Forbidden" }); return;
      }
      if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); res.end(); return; }
      const agent = [...this.capabilities].find(([, token]) => url.pathname === `/mcp/${token}`)?.[0];
      if (!agent) { reply(403, { error: "Forbidden" }); return; }
      const managed = this.managed.get(agent);
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (managed ? 8 * 1024 * 1024 : 128 * 1024)) { reply(413, { error: "Request too large" }); return; }
        chunks.push(Buffer.from(chunk));
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      this.closing.signal.throwIfAborted();
      if (rpc.id === undefined) { res.writeHead(202); res.end(); return; }
      const result = (value: unknown) => reply(200, { jsonrpc: "2.0", id: rpc.id, result: value });
      if (rpc.method === "initialize") {
        result({ protocolVersion: "2025-03-26", capabilities: { tools: {} },
          serverInfo: { name: "agent-collab", version: "0.1.0" },
          instructions: managed ? "Handoffs are automatic. Use create_files for new files. For edits acquire_file_lock with read=true, then write_locked_file with release=true. One tool at a time."
            : "Search room memory for handoffs. Always acquire_file_lock, read_locked_file, write_locked_file, then release_file_lock to publish. Direct edits never sync. Save concise handoffs." });
      } else if (rpc.method === "tools/list") {
        if (managed) { result({tools:managedTools}); return; }
        const remote = await fetch(this.memoryEndpoint, { method: "POST", redirect:"error", signal:AbortSignal.timeout(8000), headers: { "content-type": "application/json", accept:"application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
        if (!remote.ok) throw new Error("Room memory is unavailable.");
        const data = await remote.json() as { result: { tools: unknown[] } };
        result({ tools: [...tools, ...data.result.tools] });
      } else if (rpc.method === "tools/call") {
        const name = rpc.params?.name;
        if (!managed && (name === "search_room_memory" || name === "save_room_memory")) {
          const remote = await fetch(this.memoryEndpoint, { method: "POST", redirect:"error", signal:AbortSignal.timeout(8000), headers: { "content-type": "application/json", accept:"application/json, text/event-stream" },
            body: JSON.stringify({ ...rpc, params: { ...rpc.params, arguments: { ...rpc.params.arguments, agent_id: agent } } }) });
          reply(remote.status, await remote.json()); return;
        }
        try {
          const disconnected = new AbortController();
          res.once("close",()=>{ if (!res.writableEnded) disconnected.abort(); });
          const signal = managed ? AbortSignal.any([managed.signal,disconnected.signal]) : this.closing.signal;
          const value = await this.call(agent, name, rpc.params?.arguments ?? {}, signal);
          result({ content: [{ type: "text", text: value }] });
        } catch (error) {
          result({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });
        }
      } else if (rpc.method === "ping") result({});
      else reply(200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } });
    } catch {
      if (!res.headersSent) reply(400, { error: "Invalid request or unavailable room service" });
    }
  }

  get signal(): AbortSignal { return this.closing.signal; }

  async memory(query: string, save = false, agent = "managed"): Promise<string> {
    this.signal.throwIfAborted();
    const response = await fetch(this.memoryEndpoint, {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(6000),
      headers:{"content-type":"application/json", accept:"application/json, text/event-stream"},
      body:JSON.stringify({jsonrpc:"2.0", id:1, method:"tools/call", params:{
        name:save ? "save_room_memory" : "search_room_memory", arguments:save ? {note:query,agent_id:agent} : {query}
      }})
    });
    if (!response.ok) throw new Error("Room memory unavailable.");
    const raw = await response.text();
    const body = JSON.parse(raw.match(/^data: (.+)$/m)?.[1] ?? raw);
    if (body.error || body.result?.isError) throw new Error("Room memory unavailable.");
    return String(body.result?.content?.[0]?.text ?? "").slice(0,2000);
  }

  private async acquire(owner: string, file: string, signal: AbortSignal, onWait?: () => void): Promise<Lease> {
    const ticket = {owner};
    const queue = this.queues.get(file) ?? [];
    this.queues.set(file, queue);
    queue.push(ticket);
    this.locksChanged?.();
    if (queue.length > 1 || this.leases.has(file)) onWait?.();
    try {
      const until = Date.now() + 110_000;
      while (queue[0] !== ticket || this.leases.has(file)) {
        signal.throwIfAborted();
        this.signal.throwIfAborted();
        if (Date.now() > until) throw new Error("Timed out waiting for a local agent.");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      this.signal.throwIfAborted();
      if (!this.sync.canSync(file)) throw new Error("Workspace unavailable or unsupported file.");
      const lock = await this.locks.acquire(file, signal, onWait);
      if (this.signal.aborted || signal.aborted || !this.sync.canSync(file)) {
        this.locks.abandon(lock);
        throw new Error("Room closed while waiting.");
      }
      const lease = {owner, token:randomBytes(24).toString("hex"), lock, expires:Date.now()+LEASE_MS, busy:false};
      this.leases.set(file, lease);
      return lease;
    } finally {
      queue.splice(queue.indexOf(ticket),1);
      if (!queue.length) this.queues.delete(file);
      this.locksChanged?.();
    }
  }

  private async drop(file: string, lease: Lease, uncertain = false): Promise<void> {
    if (this.leases.get(file) !== lease) return;
    lease.busy = true;
    try {
      if (uncertain || !this.locks.owns(lease.lock)) this.locks.abandon(lease.lock);
      else await this.locks.release(lease.lock);
    } finally {
      if (this.leases.get(file) === lease) this.leases.delete(file);
      this.locksChanged?.();
    }
  }

  // One transaction per file. A model never sees the lease or room credentials.
  async edit(owner: string, file: string, expected: string, content: string | null, signal: AbortSignal, progress?: (message:string)=>void, review?:ReviewRef): Promise<void> {
    snapshot(content);
    const start = performance.now();
    let queued = false;
    const lease = await this.acquire(owner, file, signal, () => {
      if (!queued) progress?.("Queued behind another writer for " + file);
      queued = true;
    });
    lease.busy = true;
    let uncertain = false;
    try {
      progress?.("Granted " + file + (queued ? " after " + Math.round(performance.now()-start) + " ms" : ""));
      await this.locks.validate(lease.lock);
      const latest = await this.sync.read(file,true);
      if (latest.version !== expected) throw new Error("Stale edit. Read " + file + " again.");
      signal.throwIfAborted();
      this.signal.throwIfAborted();
      uncertain = true;
      await this.sync.commit(lease.lock, latest.version, content, signal, review);
      uncertain = false;
    } finally { await this.drop(file, lease, uncertain); }
  }

  private async readLease(file:string, lease:Lease, managed?:ManagedAgent) {
    const current = await this.sync.read(file,true);
    const latest = managed?.draft ? await managed.draft.locked(file,current) : current;
    lease.base = latest.version;
    if (managed) lease.source = latest.content;
    return latest;
  }

  private async finish(file:string, lease:Lease, signal:AbortSignal, managed?:ManagedAgent):Promise<string> {
    let uncertain = false;
    try {
      const content = lease.staged;
      if (content !== undefined) {
        signal.throwIfAborted();
        if (managed && !await managed.approve(file,content)) throw new Error("The user declined this file change.");
        signal.throwIfAborted();
        if (managed?.draft) {
          await this.locks.validate(lease.lock);
          signal.throwIfAborted();
          managed.draft.stage(file,snapshot(content));
        } else {
          managed?.activity("Syncing " + file + " · waiting for peer confirmation");
          uncertain = true;
          await this.sync.commit(lease.lock,lease.base!,content,signal);
          uncertain = false;
        }
        await managed?.confirmed(file,content);
      }
      return managed?.draft ? "Released. Changes are in the isolated draft." : "Released. All staged edits were acknowledged.";
    } finally { await this.drop(file,lease,uncertain); }
  }

  private async createOne(owner:string, managed:ManagedAgent, file:string, content:string, signal:AbortSignal) {
    const lease = await this.acquire(owner,file,signal,()=>managed.activity("Queued behind another writer for "+file));
    lease.busy = true;
    try {
      await this.locks.validate(lease.lock);
      const latest = await this.readLease(file,lease,managed);
      if (latest.content !== null) throw new Error("File already exists. Lock and read it before editing.");
      lease.staged = content;
    } catch (error) {
      await this.drop(file,lease);
      throw error;
    }
    await this.finish(file,lease,signal,managed);
  }

  private async createFiles(owner:string, managed:ManagedAgent, files:unknown, signal:AbortSignal) {
    if (!Array.isArray(files) || !files.length || files.length>6) throw new Error("Supply 1–6 new text files.");
    const seen = new Set<string>();
    for (const item of files) {
      if (!validPath(item?.path) || !this.sync.canSync(item.path) || typeof item.content !== "string")
        throw new Error("Unsupported new file. Supply a shared relative path and text.");
      const key = item.path.normalize().toLowerCase();
      if (seen.has(key)) throw new Error("Duplicate file: "+item.path);
      if ([...seen].some(other=>key.startsWith(other+"/") || other.startsWith(key+"/")))
        throw new Error("A file cannot also be a directory: "+item.path);
      seen.add(key);
      snapshot(item.content);
    }
    // Each worker releases its own lock before requesting another. On failure
    // stop dispatching, then account for all commits already in flight.
    const saved:string[] = [], failed:string[] = [];
    let next = 0;
    const runOne = async () => {
      const index = next++;
      const {path:file,content} = files[index];
      try {
        signal.throwIfAborted();
        managed.activity("Creating "+file+" · "+(index+1)+"/"+files.length);
        await this.createOne(owner,managed,file,content,signal);
        saved.push(file);
      } catch (error) {
        failed.push(file+". "+(error instanceof Error ? error.message : "Creation failed."));
      }
    };
    const pending = () => next<files.length && !failed.length && !signal.aborted;
    // The first approval can grant permission for all remaining files.
    while (pending() && !managed.draft && !managed.canParallelize?.()) await runOne();
    if (pending()) await Promise.all(Array.from({length:Math.min(3,files.length-next)},async()=>{
      while (pending()) await runOne();
    }));
    signal.throwIfAborted();
    if (failed.length) throw new Error("Completed "+JSON.stringify(saved)+". Failed: "+failed.join(" | "));
    return JSON.stringify({[managed.draft?"drafted":"synced"]:saved});
  }

  private async call(owner: string, name: string, args: Record<string,unknown>, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const managed = this.managed.get(owner);
    if (name === "acquire_file_lock" || (managed && name === "create_files")) {
      if (managed && (managed.acquiring || [...this.leases.values()].some(lease=>lease.owner === owner))) {
        throw new Error("Finish and release the current file before acquiring another file.");
      }
      if (managed) managed.acquiring = true;
      try {
        if (managed && name === "create_files") return await this.createFiles(owner,managed,args.files,signal);
        const file = args.path;
        if (!validPath(file)) throw new Error("Use a supported relative path.");
        managed?.activity("Requesting lock for "+file);
        const lease = await this.acquire(owner,file,signal,()=>managed?.activity("Queued behind another writer for " + file));
        if (managed) lease.expires = Infinity; // The task's abort signal ends this lease.
        if (managed && args.read === true) {
          lease.busy = true;
          try {
            await this.locks.validate(lease.lock);
            const latest = await this.readLease(file,lease,managed);
            signal.throwIfAborted();
            managed.activity("Editing "+file+" · lock granted");
            return JSON.stringify({path:file,lease:lease.token,content:latest.content});
          } catch (error) {
            await this.drop(file,lease);
            throw error;
          } finally { lease.busy = false; }
        }
        managed?.activity("Granted " + file);
        return JSON.stringify({path:file, lease:lease.token});
      } finally { if (managed) managed.acquiring = false; }
    }
    const file = args.path;
    if (!validPath(file)) throw new Error("Use a supported relative path.");
    const lease = this.leases.get(file);
    if (!lease || lease.owner !== owner || lease.token !== args.lease || lease.busy ||
        lease.expires <= Date.now() || !this.locks.owns(lease.lock)) throw new Error("A current exclusive lease is required.");
    lease.busy = true;
    try {
      await this.locks.validate(lease.lock);
      signal.throwIfAborted();
      if (!managed) lease.expires = Date.now()+LEASE_MS;
      if (name === "read_locked_file") {
        const latest = await this.readLease(file,lease,managed);
        managed?.activity("Editing "+file+" · lock granted");
        return lease.staged === undefined ? latest.content ?? "" : lease.staged ?? "";
      }
      if (name === "write_locked_file") {
        if (!lease.base || (typeof args.content !== "string" && args.content !== null)) throw new Error("Read the locked file first and supply text.");
        const source = lease.staged === undefined ? lease.source : lease.staged;
        const content = args.find === undefined ? args.content : replaceOnce(source,args.find,args.content);
        lease.staged = snapshot(content).content;
        if (managed && args.release === true) return await this.finish(file,lease,signal,managed);
        return "Staged. Call release_file_lock to commit.";
      }
      if (name === "release_file_lock") {
        return await this.finish(file,lease,signal,managed);
      }
      throw new Error("Unknown tool.");
    } finally {
      lease.busy = false;
      if (managed?.signal.aborted) await this.drop(file,lease).catch(()=>undefined);
    }
  }
}
