import type { ReviewRef } from "./projectState";
import type { Checkpoint } from "./checkpoints";
import { ensure, Proposal } from "./projectState";
import type { Edit } from "./draft";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { FileLock } from "./locks";
import { decodeFile, encodeFile, splitFile, validChunk } from "./fileChunks";
import { Inventory, MAX_SYNC_FILE_BYTES, Packet, Snapshot, snapshot, validPath } from "./syncFiles";

type Head = {path:string; version:string; revision:number; source:string; replica:string|null};
type IO = {
  owner:boolean;
  restore?:Checkpoint;
  restored?():void;
  changed?():void;
  matched?(file:string,version:string):void;
  repair?(file:string,local:Snapshot,next:Snapshot):Promise<void>;
  peers():string[];
  request(body:Packet, signal:AbortSignal):Promise<Packet>;
  send(peer:string, body:Packet):void;
  disk(file:string):Promise<Snapshot>;
  apply(file:string, next:Snapshot, backup:boolean):Promise<void>;
  approve(files:string[], owner:boolean):Promise<boolean>;
  report(message:string):void;
};
type Waiter = {peer:string; resolve(value:Snapshot):void; reject(error:Error):void; done():void};
type Transfer = {type:"pull"|"stage"; file:string; version:string; requestId?:string; fence?:number;
  parts:string[]; count:number; expires:number};

const VERSION = /^(missing|[a-f0-9]{64})$/;
const ID = /^[a-f0-9-]{36}$/i;
const fileKey = (file:string) => file.normalize("NFC").toLowerCase();

function parseHead(value:unknown):Head | undefined {
  if (!value || typeof value !== "object") return;
  const head = value as Head;
  if (!validPath(head.path) || !VERSION.test(head.version) || !Number.isSafeInteger(head.revision) ||
      !ID.test(head.source) || (head.replica !== null && !ID.test(head.replica))) throw new Error("Invalid room file version.");
  return head;
}

export class GroupSync {
  private readonly controller = new AbortController();
  private readonly incoming = new Map<string,Transfer>();
  private readonly waiters = new Map<string,Waiter>();
  private preferredReplica?:string;
  private readonly heads = new Map<string,Head>();
  private readonly operations = new Map<string,Promise<unknown>>();
  private readonly unavailable = new Map<string,string>();
  private readonly confirmed = new Set<string>();
  private readonly protectedPaths: Set<string>;
  private cursor = -1;
  private fetching = false;
  private dirty = false;
  private reviewed = false;
  private declined = false;
  private cacheQueue:Promise<unknown> = Promise.resolve();
  private cacheBytes?:number;
  ready = false;

  constructor(private readonly io:IO, private readonly inventory:Inventory, private readonly cache:string) {
    this.protectedPaths = new Set([...inventory.excluded].map(fileKey));
  }

  get signal():AbortSignal { return this.controller.signal; }

  stop():void {
    this.controller.abort();
    this.ready = false;
    for (const waiter of this.waiters.values()) waiter.reject(new Error("Left the room."));
    this.incoming.clear();
  }

  canSync(file:string):boolean {
    const key = fileKey(file);
    const head = this.heads.get(key);
    return this.ready && !this.protectedPaths.has(key) &&
      (!head || head.path === file);
  }

  list():string[] {
    return [...this.heads.values()].filter(head => head.version !== "missing" &&
      this.confirmed.has(head.path) && !this.unavailable.has(head.path) && this.canSync(head.path)).map(head => head.path).sort();
  }

  get issues() { return [...this.unavailable].map(([path,reason])=>({path,reason})); }

  retry():void {
    if (this.declined) {
      this.declined = false;
      this.cursor = -1;
    }
    this.changed();
  }

  async compare(file:string) {
    return this.serialize(file,async()=>{
      const head = await this.authoritative(file,this.signal);
      ensure(head,"No room copy to restore.");
      const local = await this.io.disk(file);
      const remote = await this.fetch(head);
      return {local,remote};
    });
  }

  async repair(file:string,local:Snapshot,remote:Snapshot) {
    await this.serialize(file,async()=>{
      const head = await this.authoritative(file,this.signal);
      ensure(this.io.repair && head && head.version === remote.version,"Room file changed. Compare again.");
      await this.io.repair(file,local,remote);
      this.protectedPaths.delete(fileKey(file));
      this.confirmed.add(file);
      this.unavailable.delete(file);
      this.io.changed?.();
    });
  }

  async rememberDraft(edits:Edit[]):Promise<Proposal[]> {
    for (const edit of edits) await this.store(snapshot(edit.content));
    return edits.map(({path,base,version})=>({path,base,version}));
  }

  async proposal(change:Proposal,source:string):Promise<Edit> {
    const value = await this.fetch({...change,source,replica:null,revision:0},true);
    if (value.content !== null) await this.store(value);
    return {...change,content:value.content};
  }

  async verify(files:ReadonlyMap<string,Snapshot>,revision:number) {
    const manifest = await this.io.request({action:"manifest",after:-1},this.signal);
    ensure(manifest.revision === revision && Array.isArray(manifest.heads),"Room changed. Retry the snapshot.");
    const current = manifest.heads.map(parseHead).filter(head=>head && head.version !== "missing");
    ensure(current.length === files.size && current.every(head=>head && files.get(head.path)?.version === head.version),
      "Some files are missing or out of date. Repair sync before continuing.");
  }

  localConflict(file:string,error:unknown) {
    if (this.heads.has(fileKey(file))) this.failed(file,error);
  }

  private failed(file:string,error:unknown) {
    this.unavailable.set(file,error instanceof Error ? error.message : "Transfer failed.");
    this.io.changed?.();
  }

  changed():void {
    // A departed peer can no longer acknowledge a transfer. Let its callers
    // try the next member immediately instead of waiting for the network timer.
    const online = new Set(this.io.peers());
    if (this.preferredReplica && !online.has(this.preferredReplica)) this.preferredReplica = undefined;
    for (const waiter of this.waiters.values()) {
      if (!online.has(waiter.peer)) waiter.reject(new Error("Transfer peer left the room."));
    }
    this.dirty = true;
    if (this.fetching || this.declined || this.signal.aborted) return;
    this.fetching = true;
    void (async () => {
      while (this.dirty && !this.signal.aborted) {
        this.dirty = false;
        await this.refresh();
      }
    })().catch(error => {
      if (!this.signal.aborted) this.io.report(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      this.fetching = false;
      if (this.dirty) this.changed();
    });
  }

  private async refresh():Promise<void> {
    const manifest = await this.io.request({action:"manifest",after:this.cursor},this.signal);
    this.signal.throwIfAborted();
    if (!manifest.seeded) {
      if (!this.io.owner) return;
      const restore = this.io.restore;
      if (restore) {
        ensure(manifest.projects === true,"Update the coordinator before restoring a project.");
        ensure(!this.inventory.versions.size && !this.inventory.excluded.size,"Use an empty folder to restore a project.");
        for (const value of restore.files.values()) await this.store(value);
        for (const value of restore.drafts.values()) await this.store(value);
        await this.io.request({action:"seed",files:[...restore.files].map(([name,value])=>[name,value.version]),project:restore.project},this.signal);
        this.dirty = true;
        return;
      }
      const files = [...this.inventory.versions.entries()];
      if (files.length && !await this.io.approve(files.map(([file])=>file),true)) {
        this.declined = true;
        throw new Error("Room files have not been shared. Reconnect to review.");
      }
      await this.io.request({action:"seed",files},this.signal);
      this.dirty = true;
      return;
    }
    if (!Array.isArray(manifest.heads) || !Number.isSafeInteger(manifest.revision)) throw new Error("Invalid workspace manifest.");
    if (this.io.restore) {
      this.io.restore = undefined;
      this.io.restored?.();
    }
    const changed = new Set<string>(this.unavailable.keys());
    for (const entry of manifest.heads) {
      const head = parseHead(entry);
      if (!head) throw new Error("Invalid workspace manifest entry.");
      this.remember(head);
      changed.add(head.path);
    }
    this.cursor = manifest.revision as number;
    if (!this.reviewed) {
      const conflicts = [...this.heads.values()].filter(head => this.inventory.versions.has(head.path) &&
        this.inventory.versions.get(head.path) !== head.version && !this.protectedPaths.has(fileKey(head.path)));
      if (conflicts.length && !await this.io.approve(conflicts.map(head=>head.path),false)) {
        this.declined = true;
        throw new Error("Room folder review was declined. Reconnect to review.");
      }
      for (const file of this.inventory.versions.keys()) {
        if (!this.heads.has(fileKey(file))) this.protectedPaths.add(fileKey(file));
      }
      for (const head of conflicts) this.confirmed.add(head.path);
      this.reviewed = true;
    }
    const files = [...changed];
    for (let offset=0; offset<files.length; offset+=6) {
      await Promise.all(files.slice(offset,offset+6).map(file =>
        this.serialize(file,async () => {
          const head = this.heads.get(fileKey(file));
          if (head) await this.install(head);
        }).catch(error => this.failed(file,error))));
    }
    this.signal.throwIfAborted();
    this.io.changed?.();
    if (!this.ready) {
      this.ready = true;
      this.io.report(this.unavailable.size
        ? "Room ready. " + this.unavailable.size + " file(s) are unavailable or need local review."
        : "Room workspace ready. Managed agents can start.");
    }
  }

  private remember(head:Head):void {
    const key = fileKey(head.path);
    if ((this.heads.get(key)?.revision ?? -1) <= head.revision) this.heads.set(key,head);
  }

  private serialize<T>(file:string, action:()=>Promise<T>):Promise<T> {
    const key = fileKey(file);
    const result = (this.operations.get(key) ?? Promise.resolve()).catch(()=>undefined).then(() => {
      this.signal.throwIfAborted();
      return action();
    });
    this.operations.set(key,result);
    const remove = () => { if (this.operations.get(key) === result) this.operations.delete(key); };
    void result.then(remove,remove);
    return result;
  }

  private async install(head:Head):Promise<Snapshot> {
    if (this.protectedPaths.has(fileKey(head.path))) throw new Error("This room file is unavailable in your folder.");
    const local = await this.io.disk(head.path);
    if (local.version !== head.version) {
      const starting = this.inventory.versions.get(head.path);
      if (!this.confirmed.has(head.path) && local.version !== "missing" && starting === undefined) {
        throw new Error("Local file is outside the room snapshot: " + head.path);
      }
      await this.io.apply(head.path,await this.fetch(head),!this.ready && local.content !== null);
    }
    this.io.matched?.(head.path,head.version);
    this.confirmed.add(head.path);
    if (this.unavailable.delete(head.path)) this.io.changed?.();
    return this.io.disk(head.path);
  }

  private async authoritative(file:string, signal:AbortSignal):Promise<Head | undefined> {
    const result = await this.io.request({action:"head",path:file},signal);
    const head = parseHead(result.head);
    if (head && head.path !== file) throw new Error("Use the room filename " + head.path);
    if (head) this.remember(head);
    return head;
  }

  read(file:string):Promise<Snapshot> {
    return this.serialize(file,async () => {
      const head = await this.authoritative(file,this.signal);
      if (!head) {
        const local = await this.io.disk(file);
        ensure(local.content === null,"Private local file cannot be shared: " + file);
        return local;
      }
      try { return await this.install(head); }
      catch (error) { this.failed(file,error); throw error; }
    });
  }

  commit(lock:FileLock, base:string, next:Snapshot, signal:AbortSignal, committed:()=>void, review?:ReviewRef):Promise<void> {
    return this.serialize(lock.path,async () => {
      const combined = AbortSignal.any([signal,this.signal]);
      combined.throwIfAborted();
      const previous = await this.authoritative(lock.path,combined);
      if ((previous?.version ?? "missing") !== base) throw new Error("Stale edit. Read " + lock.path + " again.");
      const peers = this.io.peers().slice();
      const preferred = this.preferredReplica;
      if (preferred && peers.includes(preferred)) {
        peers.splice(peers.indexOf(preferred),1);
        peers.unshift(preferred);
      }
      if (!peers.length) throw new Error("Connect another room member to confirm the write.");
      await this.store(next);
      const descriptor = {path:lock.path,version:next.version,requestId:lock.requestId,fence:lock.fencingToken};
      let replicated = false;
      for (const peer of peers) {
        combined.throwIfAborted();
        if (!this.io.peers().includes(peer)) continue;
        const id = randomUUID();
        try {
          const received = this.wait(id,peer,combined,30000);
          try { this.transfer(peer,id,"stage",lock.path,next,descriptor); }
          catch { this.waiters.get(id)?.reject(new Error("Could not send file.")); }
          await received;
          this.preferredReplica = peer;
          replicated = true;
          break;
        } catch { combined.throwIfAborted(); }
      }
      if (!replicated) throw new Error("No room member could confirm " + lock.path + ".");
      const body = {action:"commit",...descriptor,base,review};
      // A retry resolves a lost HTTP response using the original commit ID.
      const result = await this.io.request(body,combined).catch(() => this.io.request(body,combined));
      const head = parseHead(result.head);
      if (!head) throw new Error("Room did not confirm the file commit.");
      committed();
      this.remember(head);
      try {
        await this.install(this.heads.get(fileKey(head.path)) ?? head);
      } catch (error) {
        this.failed(head.path,error);
        this.io.report("The room committed " + head.path + ". This device needs to catch up.");
      }
    });
  }

  private wait(id:string, peer:string, signal:AbortSignal, timeout:number):Promise<Snapshot> {
    return new Promise((resolve,reject) => {
      const abort = () => finish(new Error("File transfer cancelled."));
      const timer = setTimeout(() => finish(new Error("File transfer timed out.")),timeout);
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort",abort);
        this.waiters.delete(id);
        this.incoming.delete(peer+"/"+id);
      };
      const finish = (error:Error) => { done(); reject(error); };
      this.waiters.set(id,{peer,done,resolve:value=>{done();resolve(value);},reject:finish});
      signal.addEventListener("abort",abort,{once:true});
      if (signal.aborted) abort();
    });
  }

  private async fetch(head:Head,proposal=false):Promise<Snapshot> {
    ensure(validPath(head.path) && VERSION.test(head.version),"Invalid file request.");
    if (head.version === "missing") return snapshot(null);
    const cached = await this.cached(head.version);
    if (cached) return cached;
    const online = this.io.peers();
    const peers = [...new Set([head.source,head.replica,...online])].filter((peer):peer is string => !!peer && online.includes(peer));
    for (const peer of peers) {
      this.signal.throwIfAborted();
      if (!this.io.peers().includes(peer)) continue;
      const id = randomUUID();
      try {
        const received = this.wait(id,peer,this.signal,25000);
        try { this.io.send(peer,{type:"group.file.get",id,path:head.path,version:head.version,proposal}); }
        catch { this.waiters.get(id)?.reject(new Error("Could not request file.")); }
        const value = await received;
        if (value.version === head.version) return value;
      } catch { /* Try another device with the same committed version. */ }
    }
    throw new Error("No connected device has " + head.path + " at its current version.");
  }

  private transfer(peer:string,id:string,mode:Transfer["type"],file:string,value:Snapshot,descriptor:Packet = {}):void {
    const parts = value.content === null ? [""] : splitFile(encodeFile(value));
    for (const [index,part] of parts.entries()) {
      this.io.send(peer,{...descriptor,type:"group.file.chunk",mode,id,path:file,version:value.version,count:parts.length,index,part});
    }
  }

  async receive(message:Packet, peer:string):Promise<void> {
    if (this.signal.aborted || !this.io.peers().includes(peer) || typeof message.id !== "string" || !ID.test(message.id)) return;
    const id = message.id, waiter = this.waiters.get(id);
    if (message.type === "group.file.reject" || message.type === "group.file.stored") {
      if (waiter?.peer === peer) {
        if (message.type === "group.file.stored") waiter.resolve(snapshot(null));
        else waiter.reject(new Error("Peer could not transfer the file."));
      }
      return;
    }
    const file = message.path, version = message.version;
    if (!validPath(file) || typeof version !== "string" || !VERSION.test(version)) return;
    if (message.type === "group.file.get") {
      try {
        let value:Snapshot;
        if (message.proposal === true) {
          const result = await this.io.request({action:"proposal",path:file,version},this.signal);
          ensure(result.ok === true,"Draft no longer shared.");
          const cached = await this.cached(version);
          ensure(cached,"Draft unavailable.");
          value = cached;
        } else {
          const head = await this.authoritative(file,this.signal);
          if (head?.version !== version) throw new Error("File version changed.");
          value = await this.cached(version) ?? await this.io.disk(file);
        }
        if (value.version !== version) throw new Error("File is not available.");
        this.transfer(peer,id,"pull",file,value);
      } catch { this.io.send(peer,{type:"group.file.reject",id}); }
      return;
    }
    if (message.type !== "group.file.chunk" || !validChunk(message.part,message.index,message.count) ||
        (message.mode !== "pull" && message.mode !== "stage")) return;
    if (message.mode === "pull" && waiter?.peer !== peer) return;
    const key = peer + "/" + id;
    for (const [pending,part] of this.incoming) if (part.expires <= Date.now()) this.incoming.delete(pending);
    let entry = this.incoming.get(key);
    if (!entry) {
      if (this.incoming.size >= 20 || message.index !== 0) return;
      entry = {type:message.mode,file,version,count:message.count as number,parts:[],expires:Date.now()+30000};
      if (entry.type === "stage") {
        if (typeof message.requestId !== "string" || !ID.test(message.requestId) ||
            typeof message.fence !== "number" || !Number.isSafeInteger(message.fence)) return;
        entry.requestId = message.requestId;
        entry.fence = message.fence;
      }
      this.incoming.set(key,entry);
    }
    if (entry.file !== file || entry.version !== version || entry.type !== message.mode ||
        entry.requestId !== message.requestId || entry.fence !== message.fence ||
        entry.count !== message.count || entry.parts.length !== message.index) return;
    entry.parts.push(message.part);
    entry.expires = Date.now()+30000;
    if (entry.parts.length < entry.count) return;
    this.incoming.delete(key);
    try {
      const value = version === "missing" && entry.parts.length === 1 && entry.parts[0] === ""
        ? snapshot(null) : decodeFile(entry.parts.join(""),version);
      if (entry.type === "pull") { waiter?.resolve(value); return; }
      const receipt = {path:file,version,requestId:entry.requestId,fence:entry.fence,writer:peer};
      await this.io.request({action:"check_stage",...receipt},this.signal);
      await this.store(value);
      await this.io.request({action:"ack",...receipt},this.signal);
      this.io.send(peer,{type:"group.file.stored",id});
    } catch {
      if (entry.type === "pull") waiter?.reject(new Error("Invalid file content."));
      else this.io.send(peer,{type:"group.file.reject",id});
    }
  }

  private async cached(version:string):Promise<Snapshot | undefined> {
    if (version === "missing") return snapshot(null);
    try {
      const content = await fs.readFile(path.join(this.cache,version),"utf8");
      const value = snapshot(content);
      if (value.version === version) return value;
    } catch { /* Try a live copy. */ }
  }

  private async store(value:Snapshot):Promise<void> {
    const content = value.content;
    if (content === null) return;
    const saved = this.cacheQueue.catch(()=>undefined).then(async () => {
      this.signal.throwIfAborted();
      if (await this.cached(value.version)) return;
      await fs.mkdir(this.cache,{recursive:true,mode:0o700});
      if (this.cacheBytes === undefined) {
        this.cacheBytes = 0;
        for (const item of await fs.readdir(this.cache,{withFileTypes:true})) {
          if (item.isFile()) this.cacheBytes += (await fs.stat(path.join(this.cache,item.name))).size;
        }
      }
      const bytes = Buffer.byteLength(content);
      if (bytes > MAX_SYNC_FILE_BYTES || this.cacheBytes + bytes > 512 * 1024 * 1024) {
        throw new Error("Local room cache is full.");
      }
      const target = path.join(this.cache,value.version);
      const temporary = target + "." + randomUUID();
      const handle = await fs.open(temporary,"wx",0o600);
      try {
        try { await handle.writeFile(content); await handle.sync(); }
        finally { await handle.close(); }
        await fs.rename(temporary,target);
        this.cacheBytes += bytes;
      } finally { await fs.rm(temporary,{force:true}); }
    });
    this.cacheQueue = saved;
    await saved;
  }
}
