import { roomStorageId } from "./coordinator";
import type { ReviewRef } from "./projectState";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { FileLock, FileLockManager } from "./locks";
import { CollaborationSession } from "./session";
import { digest, Inventory, MAX_SYNC_FILE_BYTES, Packet, Snapshot, snapshot, validPath } from "./syncFiles";
import { WorkspaceJoin } from "./workspaceJoin";
import { GroupSync } from "./groupSync";
import { decodeFile, encodeFile, splitFile, validChunk } from "./fileChunks";

export { MAX_SYNC_FILE_BYTES, snapshot, validPath };

type Pending = { id: string; version: string; fence: number; index?:number; finish: (failure?: Error) => void };
const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

// Untrusted paths are checked on both sides. No writes originate from a watcher.
export class WorkspaceSync {
  private root = "";
  private epoch = "";
  private peerEpoch = "";
  private digest = "";
  private peerDigest = "";
  private failed = false;
  private peerCanJoin = false;
  private peerCanSkip = false;
  private peerCanChunk = false;
  private readonly incoming = new Map<string,{file:string; version:string; fence:number; request:string; count:number; parts:string[]; expires:number}>();
  private joining?: WorkspaceJoin;
  private group?: GroupSync;
  private backupFolder?: string;
  private folder = "";
  private readonly versions = new Map<string, string>();
  private readonly excluded = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private readonly active = new Set<string>();
  private readonly seen = new Set<string>();

  constructor(private readonly session: CollaborationSession, private readonly locks: FileLockManager,
    private readonly report: (message: string, backups?: string) => void, private readonly storage?: string, private readonly changed?:()=>void) {}

  get projectSync() { return this.group; }

  get groupRoom(): boolean { return !!this.session.state.group; }

  get ready(): boolean {
    if (this.session.state.group) return this.session.state.status === "connected" && !!this.group?.ready;
    return !this.joining && !!this.epoch && !!this.peerEpoch && !!this.digest && this.digest === this.peerDigest &&
      !this.failed && this.session.state.status === "connected" && !!this.session.state.remotePeerId;
  }

  canSync(file: string): boolean {
    return this.ready && validPath(file) && !this.excluded.has(file) && (!this.group || this.group.canSync(file));
  }

  list(): string[] { return this.group?.list() ?? [...this.versions.keys()].filter(f => !this.excluded.has(f)).sort(); }

  peerListChanged():void { this.group?.changed(); }

  async start(): Promise<void> {
    if (this.epoch || !(this.session.state.group || this.session.state.remotePeerId)) return;
    const folders = vscode.workspace.workspaceFolders;
    if (!vscode.workspace.isTrusted || folders?.length !== 1 || folders[0].uri.scheme !== "file") {
      throw new Error("Open one trusted local folder for managed collaboration.");
    }
    const epoch = this.epoch = randomUUID();
    const root = await fs.realpath(folders[0].uri.fsPath);
    if (epoch !== this.epoch) return;
    this.root = root;
    this.folder = folders[0].uri.fsPath;
    const scanned = await this.scan(epoch);
    if (epoch !== this.epoch) return;
    for (const [file, version] of scanned.versions) this.versions.set(file, version);
    for (const file of scanned.excluded) this.excluded.add(file);
    if (this.session.state.group) {
      const room = this.session.state.roomId;
      if (!this.storage || !room || !/^[a-f0-9-]{36}$/i.test(room)) throw new Error("Private room storage is unavailable.");
      const group = this.group = new GroupSync({
        owner:this.session.state.role === "host",
        restore:this.session.restore,
        restored:()=>{ if (this.epoch === epoch) this.session.restore = undefined; },
        changed:this.changed,
        matched:(file,version)=>{
          if (this.epoch !== epoch) return;
          if (version === "missing") this.versions.delete(file);
          else this.versions.set(file,version);
        },
        repair:async (file,local,next)=>{
          const current = await this.disk(file);
          if (current.version !== local.version || this.epoch !== epoch) throw new Error("Local file changed. Compare again.");
          const old = this.versions.get(file), excluded = this.excluded.delete(file);
          if (current.content === null) this.versions.delete(file);
          else this.versions.set(file,current.version);
          try {
            this.check(file,epoch,false,true);
            if (local.version !== next.version) {
              await this.apply(file,local.version,next,epoch,async()=>{},false,true,true);
            }
          } catch (error) {
            if (epoch === this.epoch) {
              if (old === undefined) this.versions.delete(file); else this.versions.set(file,old);
              if (excluded) this.excluded.add(file);
            }
            throw error;
          }
          this.report("Repaired " + file,this.backupFolder);
        },
        peers:() => (this.session.state.peers ?? []).map(peer=>peer.peerId),
        request:(body,signal)=>this.session.roomRequest(body,signal),
        send:(peer,body)=>this.session.sendData(body,peer),
        disk:file=>this.disk(file),
        apply:(file,next,backup)=>this.apply(file,this.versions.get(file) ?? "missing",next,epoch,async()=>{},false,true,backup),
        approve:async (files,owner) => {
          const action = owner ? "Share room files" : "Back up and use room versions";
          const detail = [this.folder,...files.slice(0,12),...(files.length > 12 ? ["… plus " + (files.length-12) + " more"] : [])].join("\n");
          const question = owner ? "Share " + files.length + " files with this room?" : "Use room versions for " + files.length + " files?";
          const warning = owner ? "Review for secrets and private files before sharing.\n" : "";
          const choice = await vscode.window.showWarningMessage(question,{modal:true,detail:warning+detail},action,...(files.length>12 ? ["Review all paths"] : []));
          if (choice !== "Review all paths") return choice === action;
          const document = await vscode.workspace.openTextDocument({language:"plaintext",content:files.join("\n")});
          await vscode.window.showTextDocument(document,{preview:true});
          return await vscode.window.showWarningMessage(question,action) === action;
        },
        report:message=>this.report(message,this.backupFolder)
      },scanned,path.join(this.storage,"room-cache",roomStorageId(this.session.signalingUrl,room)));
      group.changed();
      return;
    }
    this.digest = digest(scanned);
    this.send({type:"file.manifest", manifest:this.digest, protocol:2, join:1, skip:1, chunks:1});
    this.reportMatch();
  }

  private async scan(epoch: string): Promise<Inventory> {
    const versions = new Map<string, string>(), excluded = new Set<string>();
    const files = await vscode.workspace.findFiles("**/*", "**/{.git,node_modules,dist,build,out,vendor,coverage,.agent-collab}/**");
    for (const uri of files) {
      if (epoch !== this.epoch) throw new Error("Room changed.");
      const file = path.relative(this.folder, uri.fsPath).split(path.sep).join("/");
      if (!validPath(file)) continue;
      try {
        const current = await this.disk(file);
        if (epoch !== this.epoch) throw new Error("Room changed.");
        if (current.content !== null) versions.set(file, current.version);
      } catch {
        if (epoch !== this.epoch) throw new Error("Room changed.");
        excluded.add(file);
      }
    }
    if (epoch !== this.epoch) throw new Error("Room changed.");
    return { versions, excluded };
  }

  private reportMatch(): void {
    if (!this.digest || !this.peerDigest || this.joining || this.failed) return;
    if (this.ready) {
      this.report("Workspace snapshots match. Managed agents are ready.", this.backupFolder);
      return;
    }
    const {role, remotePeerId} = this.session.state;
    if (!this.peerCanJoin || !role || !remotePeerId) {
      this.report("Folders differ. Install Agent Collaboration 0.0.8 or later on both computers and reconnect.");
      return;
    }
    const epoch = this.epoch;
    const join = this.joining = new WorkspaceJoin(role, remotePeerId, this.locks, {
      folder: this.folder, canSkip:this.peerCanSkip, chunks:this.peerCanChunk,
      send: data => { if (epoch === this.epoch) this.send(data); },
      read: file => this.readChecked(file, epoch, true),
      apply: (file, base, next, verify) => this.apply(file, base, next, epoch, verify, true),
      rescan: async () => digest(await this.scan(epoch))
    });
    const local = { versions: new Map(this.versions), excluded: new Set(this.excluded) };
    void join.run(local, this.peerDigest).then(result => {
      if (this.joining !== join) return;
      this.joining = undefined;
      for (const file of result.reserved) {
        this.excluded.add(file);
        this.versions.delete(file);
      }
      this.digest = this.peerDigest = result.final;
      this.reportMatch();
    }, error => {
      if (this.joining !== join) return;
      this.failed = true;
      this.joining = undefined;
      join.cancel();
      this.report("Sync paused. " + (error instanceof Error ? error.message : "Could not finish joining.") +
        " Reconnect to review remaining differences.", this.backupFolder);
    });
  }

  stop(): void {
    this.group?.stop();
    this.group = undefined;
    this.joining?.cancel();
    this.joining = undefined;
    this.peerCanJoin = false;
    this.peerCanSkip = false;
    this.peerCanChunk = false;
    this.incoming.clear();
    this.backupFolder = undefined;
    this.folder = "";
    this.epoch = this.peerEpoch = this.digest = this.peerDigest = this.root = "";
    this.failed = false;
    this.versions.clear();
    this.excluded.clear();
    this.active.clear();
    this.seen.clear();
    for (const entry of this.pending.values()) entry.finish(new Error("Disconnected before the peer confirmed the edit."));
    this.pending.clear();
  }
  dispose(): void { this.stop(); }

  private send(data: Packet): void {
    this.session.sendData({ ...data, roomId:this.session.state.roomId, epoch:this.epoch, target:this.peerEpoch });
  }

  private check(file: string, epoch: string, joining = false, groupApply = false): void {
    const allowed = joining ? this.joining?.active && !this.failed && this.session.state.status === "connected" &&
      validPath(file) && !this.excluded.has(file) : groupApply
      ? !!this.group && this.session.state.status === "connected" && validPath(file) && !this.excluded.has(file)
      : this.canSync(file);
    if (!epoch || epoch !== this.epoch || !allowed || !vscode.workspace.isTrusted) throw new Error("File is unsupported or the room is not ready.");
    // VS Code may use a symlinked workspace root even when disk operations use the real path.
    const targets = [this.root, this.folder].map(root => path.resolve(root, file).normalize().toLowerCase());
    if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === "file" &&
        targets.includes(path.resolve(doc.uri.fsPath).normalize().toLowerCase()))) {
      throw new Error("Save or close unsaved editor changes to " + file);
    }
  }

  async read(file: string, underLease = false): Promise<Snapshot> {
    if (this.group && underLease) {
      this.check(file,this.epoch);
      return this.group.read(file);
    }
    return this.readChecked(file, this.epoch, false);
  }

  private async readChecked(file: string, epoch: string, joining: boolean, groupApply = false): Promise<Snapshot> {
    this.check(file, epoch, joining, groupApply);
    const current = await this.disk(file);
    this.check(file, epoch, joining, groupApply);
    if (current.version !== (this.versions.get(file) ?? "missing")) {
      if (this.group) {
        const error = new Error("Local changes block " + file + ". Select the file under Project to compare and repair.");
        this.group.localConflict(file,error);
        throw error;
      }
      throw new Error("Local changes outside the broker block " + file + ". Reconcile both copies and reconnect.");
    }
    return current;
  }

  private async target(file: string, create = false): Promise<string> {
    if (!this.root || !validPath(file)) throw new Error("Invalid workspace path.");
    let dir = this.root;
    const parts = file.split("/");
    for (const [i, part] of parts.entries()) {
      const next = path.join(dir, part);
      const final = i === parts.length - 1;
      const siblings = await fs.readdir(dir);
      if (!siblings.includes(part) && siblings.some(s => s.normalize().toLowerCase() === part.normalize().toLowerCase())) {
        throw new Error("Use the exact filename and case on disk.");
      }
      if (create && !final) {
        try { await fs.mkdir(next); } catch (e) { if (code(e) !== "EEXIST") throw e; }
      }
      try {
        const info = await fs.lstat(next);
        if (info.isSymbolicLink() || (final ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
          throw new Error("Linked and special files cannot participate.");
        }
      } catch (e) {
        if (code(e) === "ENOENT") return path.join(dir, ...parts.slice(i));
        throw e;
      }
      dir = next;
    }
    return dir;
  }

  private async disk(file: string): Promise<Snapshot> {
    const target = await this.target(file);
    try {
      const handle = await fs.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SYNC_FILE_BYTES) throw new Error("Unsupported file.");
        const bytes = await handle.readFile();
        return snapshot(new TextDecoder("utf-8", { fatal:true, ignoreBOM:true }).decode(bytes));
      } finally { await handle.close(); }
    } catch (e) { if (code(e) === "ENOENT") return snapshot(null); throw e; }
  }

  private async backup(file: string, content: string, epoch: string): Promise<void> {
    if (!this.storage) throw new Error("No private backup storage is available.");
    const folder = path.join(this.storage, "join-backups", epoch);
    const target = path.join(folder, file);
    await fs.mkdir(path.dirname(target), {recursive:true, mode:0o700});
    try { await fs.writeFile(target, content, {flag:"wx", mode:0o600}); }
    catch (error) {
      if (code(error) !== "EEXIST") throw error;
      await fs.writeFile(target+"."+randomUUID(), content, {flag:"wx",mode:0o600});
    }
    if (this.epoch === epoch) this.backupFolder = folder;
  }

  private async apply(file: string, base: string, next: Snapshot, epoch: string, verify: () => Promise<void>, joining = false, groupApply = false, backup = joining): Promise<void> {
    this.check(file, epoch, joining, groupApply);
    const before = await this.readChecked(file, epoch, joining, groupApply);
    if (before.version !== base) throw new Error("File changed while waiting. Read it again.");
    if (backup && before.content !== null) await this.backup(file, before.content, epoch);
    await verify();
    this.check(file, epoch, joining, groupApply);
    const target = await this.target(file, next.content !== null);
    const temp = path.join(path.dirname(target), ".agent-write-" + randomUUID());
    let staged = false;
    try {
      if (next.content !== null) {
        const mode = base === "missing" ? 0o644 : (await fs.stat(target)).mode & 0o777;
        await fs.writeFile(temp, next.content, {flag:"wx", mode});
        staged = true;
      }
      await verify();
      if ((await this.readChecked(file, epoch, joining, groupApply)).version !== base) throw new Error("File changed before commit.");
      this.check(file, epoch, joining, groupApply);
      if (next.content === null) await fs.unlink(target);
      else if (base === "missing") await fs.link(temp, target);
      else await fs.rename(temp, target);
      if (staged && base === "missing") await fs.unlink(temp);
      staged = false;
      if ((await this.disk(file)).version !== next.version) throw new Error("Disk verification failed.");
      this.check(file, epoch, joining, groupApply);
      if (next.content === null) this.versions.delete(file);
      else this.versions.set(file, next.version);
    } finally { if (staged) await fs.unlink(temp).catch(() => {}); }
  }

  async commit(lock: FileLock, base: string, content: string | null, signal: AbortSignal, review?:ReviewRef): Promise<void> {
    const file = lock.path, epoch = this.epoch, next = snapshot(content);
    this.check(file, epoch);
    if (this.active.has(file)) throw new Error("Another change is still in progress.");
    if (base === next.version) return;
    if (this.group) {
      return this.group.commit(lock,base,next,signal,()=>this.locks.abandon(lock),review);
    }
    if (!this.peerCanChunk && content !== null && Buffer.byteLength(content) > 32000) throw new Error("Update both extensions to transfer large files.");
    this.active.add(file);
    const id = randomUUID();
    try {
      await this.apply(file, base, next, epoch, async () => {
        await this.locks.validate(lock);
        signal.throwIfAborted();
      });
      this.check(file, epoch);
      if (this.peerCanChunk && content !== null) {
        const parts = splitFile(encodeFile(next));
        for (const [index,part] of parts.entries()) {
          signal.throwIfAborted();
          await this.locks.validate(lock);
          await this.sendAwait(file,id,next.version,lock.fencingToken,{type:"file.chunk", id, path:file,
            version:next.version, fence:lock.fencingToken, requestId:lock.requestId, index, count:parts.length, part});
        }
      }
      await this.sendAwait(file,id,next.version,lock.fencingToken,{type:"file.publish", id, path:file, base,
        ...(this.peerCanChunk && content !== null ? {version:next.version, chunked:true} : next),
        fence:lock.fencingToken, requestId:lock.requestId});
      this.check(file, epoch);
    } catch (e) {
      if (this.epoch === epoch) this.pause(file);
      throw e;
    } finally { if (this.epoch === epoch) this.active.delete(file); }
  }

  private async sendAwait(file:string, id:string, version:string, fence:number, packet:Packet):Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          this.pending.delete(file);
          if (error) reject(error); else resolve();
        };
        const timer = setTimeout(() => finish(new Error("No acknowledgement for " + file)), 20_000);
        this.pending.set(file, {id, version, fence, index:packet.type === "file.chunk" ? packet.index as number : undefined, finish});
        this.send(packet);
    });
  }

  private pause(file: string): void {
    this.failed = true;
    this.report("Sync paused after an unconfirmed change to " + file + ". Compare the copies and reconnect.");
  }

  async receive(msg: Packet, sender: string): Promise<void> {
    if (this.session.state.group) {
      if (!sender && msg.type === "group.changed") this.group?.changed();
      else if (sender) await this.group?.receive(msg,sender);
      return;
    }
    const epoch = this.epoch;
    if (!epoch || this.session.state.status !== "connected" || sender !== this.session.state.remotePeerId ||
        sender === this.session.localPeerId || msg.roomId !== this.session.state.roomId) return;
    if (msg.type === "file.manifest") {
      if (msg.protocol !== 2 || typeof msg.epoch !== "string" || typeof msg.manifest !== "string") {
        this.report("Both peers must install Agent Collaboration 0.0.6 or later."); return;
      }
      if (this.peerEpoch || !msg.epoch || (msg.target && msg.target !== epoch)) return;
      this.peerCanJoin = msg.join === 1;
      this.peerCanSkip = msg.skip === 1;
      this.peerCanChunk = msg.chunks === 1;
      this.peerEpoch = msg.epoch;
      this.peerDigest = msg.manifest;
      this.reportMatch();
      return;
    }
    const file = msg.path;
    if (msg.epoch !== this.peerEpoch || msg.target !== epoch) return;
    if (msg.type === "file.join") {
      this.joining?.receive(msg);
      return;
    }
    if (!validPath(file)) return;
    if (msg.type === "file.ack" || msg.type === "file.chunkAck" || msg.type === "file.reject") {
      const pending = this.pending.get(file);
      if (pending && pending.id === msg.id && pending.version === msg.version && pending.fence === msg.fence &&
          (msg.type === "file.reject" || (msg.type === "file.chunkAck" ? pending.index !== undefined && pending.index === msg.index : pending.index === undefined))) {
        pending.finish(msg.type !== "file.reject" ? undefined : new Error("Peer rejected " + file));
      }
      return;
    }
    if (msg.type === "file.chunk") {
      const response = {path:file, id:msg.id, version:msg.version, fence:msg.fence, index:msg.index};
      try {
        if (!this.peerCanChunk || !this.canSync(file) || typeof msg.id !== "string" ||
            typeof msg.version !== "string" || !/^[a-f0-9]{64}$/.test(msg.version) ||
            typeof msg.fence !== "number" || typeof msg.requestId !== "string" ||
            !validChunk(msg.part,msg.index,msg.count)) throw new Error("Invalid file chunk.");
        for (const [id,entry] of this.incoming) if (entry.expires < Date.now()) this.incoming.delete(id);
        let entry = this.incoming.get(msg.id);
        if (!entry) {
          if (msg.index !== 0 || this.incoming.size >= 8) throw new Error("Too many or out-of-order transfers.");
          if (!await this.locks.validatePeer(file,sender,msg.fence,msg.requestId)) throw new Error("Invalid writer lease.");
          entry = {file,version:msg.version,fence:msg.fence,request:msg.requestId,count:msg.count as number,parts:[],expires:Date.now()+120000};
          this.incoming.set(msg.id,entry);
        }
        if (entry.file !== file || entry.version !== msg.version || entry.fence !== msg.fence ||
            entry.request !== msg.requestId || entry.count !== msg.count || entry.parts.length !== msg.index) throw new Error("Unexpected chunk.");
        entry.parts.push(msg.part);
        entry.expires = Date.now()+120000;
        this.send({...response,type:"file.chunkAck"});
      } catch {
        if (typeof msg.id === "string") this.incoming.delete(msg.id);
        this.send({...response,type:"file.reject"});
      }
      return;
    }
    if (msg.type !== "file.publish" || !this.canSync(file) || typeof msg.id !== "string" ||
        typeof msg.requestId !== "string" || typeof msg.base !== "string" || typeof msg.fence !== "number" ||
        (!msg.chunked && msg.content !== null && typeof msg.content !== "string") || this.active.has(file) || this.seen.has(msg.id)) return;
    const fence = msg.fence, request = msg.requestId;
    const response = {path:file, id:msg.id, version:msg.version, fence};
    this.active.add(file);
    this.seen.add(msg.id);
    try {
      let next:Snapshot;
      if (msg.chunked) {
        const entry = this.incoming.get(msg.id);
        this.incoming.delete(msg.id);
        if (!entry || entry.file !== file || entry.version !== msg.version || entry.fence !== fence ||
            entry.request !== request || entry.parts.length !== entry.count) throw new Error("Incomplete file transfer.");
        next = decodeFile(entry.parts.join(""),entry.version);
      } else next = snapshot(msg.content as string | null);
      if (next.version !== msg.version || next.version === msg.base) throw new Error("Invalid file version.");
      await this.apply(file, msg.base, next, epoch, async () => {
        if (!await this.locks.validatePeer(file, sender, fence, request)) throw new Error("Invalid writer lease.");
      });
      this.send({ ...response, type:"file.ack" });
    } catch (error) {
      if (epoch === this.epoch) this.send({ ...response, type:"file.reject" });
      throw error;
    } finally { if (epoch === this.epoch) this.active.delete(file); }
  }
}
