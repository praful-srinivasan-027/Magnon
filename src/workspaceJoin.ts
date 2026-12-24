import * as vscode from "vscode";
import { FileLockManager } from "./locks";
import { digest, Inventory, MAX_SYNC_FILE_BYTES, Packet, Snapshot, snapshot, validPath } from "./syncFiles";
import { approveSharing, approveSkipping, resolveConflict } from "./joinReview";
import { encodeFile, splitFile, validChunk } from "./fileChunks";

type Role = "host" | "guest";
type Entry = [string, string | null];
type JoinIO = {
  folder: string;
  canSkip: boolean;
  chunks: boolean;
  send(data: Packet): void;
  read(file: string): Promise<Snapshot>;
  apply(file: string, base: string, next: Snapshot, verify: () => Promise<void>): Promise<void>;
  rescan(): Promise<string>;
};

function pages(local: Inventory): Entry[][] {
  const result: Entry[][] = [[]];
  let bytes = 0;
  function add(entry: Entry) {
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes + size > 24000) { result.push([]); bytes = 0; }
    result[result.length - 1].push(entry);
    bytes += size;
  }
  local.versions.forEach((version, file) => add([file, version]));
  local.excluded.forEach(file => add([file, null]));
  return result;
}

function checkNames(files: Set<string>): void {
  const names = new Map<string, string>();
  for (const file of files) {
    let prefix = "";
    for (const part of file.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.normalize().toLowerCase();
      if ((names.has(key) && names.get(key) !== prefix) || (prefix !== file && files.has(prefix))) {
        throw new Error("Resolve conflicting file or folder names first. Check " + file);
      }
      names.set(key, prefix);
    }
  }
}

function encode(value: Snapshot): string {
  if (value.content === null) throw new Error("The source file disappeared.");
  return Buffer.from(value.content).toString("base64");
}

function decode(bytes: unknown, version: string): Snapshot {
  if (typeof bytes !== "string" || bytes.length > Math.ceil(MAX_SYNC_FILE_BYTES / 3) * 4) {
    throw new Error("Invalid file transfer.");
  }
  const value = snapshot(Buffer.from(bytes, "base64").toString("utf8"));
  if (encode(value) !== bytes || value.version !== version) throw new Error("File content did not match the reviewed version.");
  return value;
}

// Each peer derives the same ordered plan. A round sends exactly one packet per
// peer. Only the current round and one early packet can be in flight.
export class WorkspaceJoin {
  private readonly controller = new AbortController();
  private readonly inbox: Packet[] = [];
  private wake?: () => void;
  private round = 0;
  private readonly signal = this.controller.signal;

  constructor(private readonly role: Role, private readonly peer: string,
    private readonly locks: FileLockManager, private readonly io: JoinIO) {}

  get active(): boolean { return !this.signal.aborted; }

  cancel(reason = "Folder review cancelled.", notify = true): void {
    if (!this.active) return;
    this.controller.abort(new Error(reason));
    this.wake?.();
    if (notify) this.io.send({type:"file.join", step:"cancel"});
  }

  receive(msg: Packet): void {
    if (!this.active) return;
    if (msg.step === "cancel") return this.cancel("Your collaborator stopped the folder review.", false);
    if (msg.round !== this.round + this.inbox.length || this.inbox.length >= 2 ||
        Buffer.byteLength(JSON.stringify(msg)) > 60000) return this.cancel("Unexpected folder review packet.");
    this.inbox.push(msg);
    this.wake?.();
  }

  private async exchange(step: string, data: Packet = {}): Promise<Packet> {
    this.signal.throwIfAborted();
    this.io.send({...data, type:"file.join", step, round:this.round});
    if (!this.inbox.length && this.active) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => this.cancel("Timed out waiting for your collaborator."), 300_000);
        this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      });
    }
    this.signal.throwIfAborted();
    const reply = this.inbox.shift();
    if (reply?.step !== step) throw new Error("The folder review steps did not match.");
    this.round++;
    return reply;
  }

  private async exchangeFile(step:string, data:Packet):Promise<Packet> {
    if (!this.io.chunks) {
      if (typeof data.bytes === "string" && data.bytes.length > Math.ceil(32000 / 3) * 4) {
        throw new Error("Update both extensions to transfer large files.");
      }
      return this.exchange(step,data);
    }
    const parts = typeof data.bytes === "string" ? splitFile(data.bytes) : [];
    let count = 0, first:Packet | undefined;
    const received:string[] = [];
    for (let index=0; index === 0 || index < Math.max(parts.length,count); index++) {
      const packet = await this.exchange(step, {...data, bytes:undefined, index, count:parts.length, part:parts[index]});
      if (index === 0) {
        first = packet;
        if (!Number.isSafeInteger(packet.count) || (packet.count as number) < 0 || (packet.count as number) > 256) throw new Error("Invalid file chunks.");
        count = packet.count as number;
      }
      if (packet.index !== index || packet.count !== count) throw new Error("Unexpected file chunk.");
      if (index < count) {
        if (!validChunk(packet.part,index,count)) throw new Error("Invalid file chunk.");
        received.push(packet.part);
      } else if (packet.part !== undefined) throw new Error("Unexpected file chunk.");
    }
    return {...first, bytes:count ? received.join("") : undefined};
  }

  private async inventory(local: Inventory, expected: string): Promise<Inventory> {
    const outgoing = pages(local);
    const versions = new Map<string, string>(), excluded = new Set<string>();
    let done = false;
    for (let i = 0; i < outgoing.length || !done; i++) {
      const packet = await this.exchange("inventory", { entries:outgoing[i] ?? [], done:i >= outgoing.length - 1 });
      if (!Array.isArray(packet.entries) || typeof packet.done !== "boolean" ||
          (done && packet.entries.length) || (!packet.done && !packet.entries.length)) throw new Error("Invalid file list.");
      for (const entry of packet.entries) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error("Invalid file entry.");
        const [file, version] = entry;
        if (!validPath(file) || versions.has(file) || excluded.has(file) || versions.size + excluded.size >= 100000) {
          throw new Error("Invalid or oversized file list.");
        }
        if (version === null) excluded.add(file);
        else if (typeof version === "string" && /^[a-f0-9]{64}$/.test(version)) versions.set(file, version);
        else throw new Error("Invalid file hash.");
      }
      done = packet.done;
    }
    if (digest({versions, excluded}) !== expected) throw new Error("The peer file list changed during review.");
    return {versions, excluded};
  }

  async run(local: Inventory, peerDigest: string) {
    return vscode.window.withProgress({
      location:vscode.ProgressLocation.Notification, title:"Joining shared workspace", cancellable:true
    }, async (progress, token) => {
      const listener = token.onCancellationRequested(() => this.cancel());
      try { return await this.reconcile(local, peerDigest, message => progress.report({ message })); }
      finally { listener.dispose(); }
    });
  }

  private async reconcile(local: Inventory, peerDigest: string, progress: (message: string) => void) {
    progress("Comparing folders…");
    const remote = await this.inventory(local, peerDigest);
    const files = new Set([...local.versions.keys(), ...remote.versions.keys()]);
    const reserved = new Set([...local.excluded, ...remote.excluded]);
    const unavailable = [...reserved].filter(file => files.has(file)).sort();
    if (unavailable.length) {
      if (!this.io.canSkip) throw new Error("One copy is linked, unreadable or oversized. Update both extensions to skip " + unavailable[0]);
      await approveSkipping(this.io.folder,unavailable,this.signal);
      const approval = await this.exchange("skip", {pathsDigest:digest({versions:new Map(),excluded:new Set(unavailable)})});
      if (approval.pathsDigest !== digest({versions:new Map(),excluded:new Set(unavailable)})) throw new Error("Skipped file lists differ.");
    }
    checkNames(new Set([...files, ...reserved]));
    const changes = [...files].sort().filter(f => !reserved.has(f) && local.versions.get(f) !== remote.versions.get(f));
    const conflicts = changes.filter(f => local.versions.has(f) && remote.versions.has(f));
    const winners = new Map<string, Role>();
    const other = this.role === "host" ? "guest" : "host";
    for (const file of changes) {
      if (!local.versions.has(file)) winners.set(file, other);
      if (!remote.versions.has(file)) winners.set(file, this.role);
    }
    if (changes.length) {
      await approveSharing(this.io.folder, changes, local.versions, remote.versions, this.signal);
      progress("Waiting for the other person to approve…");
      await this.exchange("approved");
    }
    for (const file of conflicts) {
      progress(this.role === "host" ? "Reviewing " + file : "Waiting for the host to choose a version of " + file);
      const own = await this.io.read(file);
      const preview = await this.exchangeFile("preview", {file, bytes:encodeFile(own)});
      if (preview.file !== file) throw new Error("Unexpected comparison file.");
      const theirs = decode(preview.bytes, remote.versions.get(file)!);
      const choose = (proposal?: Role) => resolveConflict(file, own.content!, theirs.content!, this.signal, proposal);
      const pick = this.role === "host" ? await choose() : undefined;
      const proposal = await this.exchange("proposal", {file, pick});
      const winner = pick ?? proposal.pick;
      if (proposal.file !== file || (winner !== "host" && winner !== "guest")) throw new Error("Invalid file choice.");
      if (this.role === "guest") {
        progress("Reviewing " + file);
        await choose(winner);
      } else progress("Waiting for your collaborator to approve " + file);
      const agreed = await this.exchange("decision", {file, winner});
      if (agreed.file !== file || agreed.winner !== winner) throw new Error("The file choices differ.");
      winners.set(file, winner);
    }
    // Check every affected path on both disks before the first mutation.
    for (const file of changes) await this.io.read(file);
    await this.exchange("prepared");
    for (const [index, file] of changes.entries()) {
      progress("Copying " + (index + 1) + " of " + changes.length + " • " + file);
      this.signal.throwIfAborted();
      if (winners.get(file) === this.role) await this.publish(file);
      else {
        const version = remote.versions.get(file)!;
        await this.accept(file, local.versions.get(file) ?? "missing", version);
        local.versions.set(file, version);
      }
    }
    progress("Verifying both folders…");
    if (await this.io.rescan() !== digest(local)) throw new Error("Files changed during setup.");
    const sharedVersions = new Map([...local.versions].filter(([file]) => !reserved.has(file)));
    const final = digest({ versions:sharedVersions, excluded:reserved });
    const confirmation = await this.exchange("verified", {digest:final});
    if (confirmation.digest !== final) throw new Error("The resulting folders differ.");
    return {final, reserved};
  }

  private async publish(file: string): Promise<void> {
    const lock = await this.locks.acquire(file, this.signal);
    try {
      const current = await this.io.read(file);
      await this.locks.validate(lock);
      const peer = await this.exchangeFile("copy", {file, bytes:encodeFile(current), fence:lock.fencingToken, request:lock.requestId});
      if (peer.file !== file || peer.bytes !== undefined) throw new Error("Unexpected copy request.");
      const ack = await this.exchange("saved", {file});
      if (ack.file !== file || ack.version !== current.version || ack.request !== lock.requestId ||
          ack.fence !== lock.fencingToken) throw new Error("Missing confirmation for " + file);
      await this.locks.release(lock);
    } catch (error) {
      this.locks.abandon(lock);
      throw error;
    }
  }

  private async accept(file: string, base: string, version: string): Promise<void> {
    const packet = await this.exchangeFile("copy", {file});
    const { fence, request } = packet;
    if (packet.file !== file || typeof fence !== "number" || !Number.isSafeInteger(fence) || typeof request !== "string") {
      throw new Error("Unexpected file or missing lock.");
    }
    const next = decode(packet.bytes, version);
    await this.io.apply(file, base, next, async () => {
      this.signal.throwIfAborted();
      if (!await this.locks.validatePeer(file, this.peer, fence, request)) throw new Error("Invalid copy lease.");
    });
    await this.exchange("saved", {file, version, fence, request});
  }
}
