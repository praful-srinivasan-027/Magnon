import { randomUUID } from "node:crypto";

export interface FileLock {
  path: string;
  ownerId: string;
  requestId: string;
  fencingToken: number;
  expiresAt: number;
}

type Backend = (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Pending = {
  request:{path:string; requestId:string; ownerId:string};
  notified:boolean;
  wake?:()=>void;
};
function valid(value: unknown): value is FileLock {
  const v = value as Partial<FileLock> | null;
  return !!v && typeof v.path === "string" && typeof v.requestId === "string" &&
    typeof v.ownerId === "string" && Number.isSafeInteger(v.fencingToken) && typeof v.expiresAt === "number";
}

export class FileLockManager {
  private readonly owned = new Map<string, FileLock>();
  private readonly pending = new Map<string, Pending>();
  private readonly renewing = new Set<FileLock>();
  private readonly timer = setInterval(() => this.tick(), 3000);
  private backend?: Backend;
  private generation = 0;
  private hasLockEvents = false;

  constructor(private localPeerId: string) {}

  setLocalPeerId(id: string): void {
    if (id !== this.localPeerId) {
      this.reset();
      this.localPeerId = id;
    }
  }

  setBackend(backend?: Backend): void {
    this.reset();
    this.backend = backend;
  }

  private reset(): void {
    this.generation++;
    this.hasLockEvents = false;
    for (const pending of this.pending.values()) {
      pending.wake?.();
      void this.backend?.({ ...pending.request, action: "cancel" }).catch(() => {});
    }
    this.pending.clear();
    // On uncertain disconnect, let outstanding grants expire instead of handing off early.
    this.owned.clear();
  }

  // The room notification only wakes a waiter. The authenticated poll below
  // must still confirm its request ID and return a live fencing token.
  lockEvent(locks:unknown):void {
    this.hasLockEvents = Array.isArray(locks);
    if (!Array.isArray(locks) || !this.pending.size) return;
    const mine = new Set(locks.filter(lock=>lock?.ownerId===this.localPeerId).map(lock=>lock.path));
    for (const pending of this.pending.values()) {
      if (!mine.has(pending.request.path.normalize().toLowerCase())) continue;
      pending.notified = true;
      pending.wake?.();
    }
  }

  private async waitForGrant(pending:Pending,signal:AbortSignal,delay:number) {
    if (pending.notified || signal.aborted) return;
    await new Promise<void>(resolve=>{
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort",done);
        pending.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done,delay);
      pending.wake = done;
      signal.addEventListener("abort",done,{once:true});
    });
  }

  dispose(): void {
    clearInterval(this.timer);
    this.setBackend();
  }

  get currentLocks(): FileLock[] { return [...this.owned.values()]; }

  async list(): Promise<FileLock[]> { return (await this.activity()).locks; }

  async activity() {
    const backend = this.backend;
    const generation = this.generation;
    if (!backend) return {locks:[],waiting:[]};
    const response = await backend({action: "list", ownerId: this.localPeerId, path: "_"});
    if (this.generation !== generation || !Array.isArray(response.locks)) throw new Error("Lock service unavailable.");
    const waiting = Array.isArray(response.waiting) ? response.waiting.filter(
      (w):w is {path:string;ownerId:string}=>typeof w?.path === "string" && typeof w.ownerId === "string") : [];
    return {locks:response.locks.filter(valid),waiting};
  }

  async validatePeer(file: string, sender: string, fence: number, requestId: string): Promise<boolean> {
    // The coordinator authenticates list with the receiver's own peer ID. Never
    // impersonate the writer on a validate call or trust a cached lock.
    if (sender === this.localPeerId) return false;
    return (await this.list()).some(lock => lock.path === file && lock.ownerId === sender &&
      lock.fencingToken === fence && lock.requestId === requestId);
  }

  owns(lock: FileLock): boolean {
    return this.owned.get(lock.path) === lock && lock.expiresAt > Date.now();
  }

  async validate(lock: FileLock): Promise<void> {
    if (!this.owns(lock) || !this.backend) throw new Error("Lease expired.");
    const result = await this.backend({ ...lock, action: "validate" });
    if (result.valid !== true || !this.owns(lock)) throw new Error("The room rejected this lease.");
  }

  async acquire(file: string, signal: AbortSignal, onWait?: () => void): Promise<FileLock> {
    const backend = this.backend;
    if (!backend || this.pending.has(file) || this.owned.has(file)) throw new Error("File is busy or disconnected.");
    const request = { path: file, requestId: randomUUID(), ownerId: this.localPeerId };
    const pending:Pending = {request,notified:false};
    this.pending.set(file,pending);
    const deadline = Date.now() + 105_000;
    let action = "acquire";
    try {
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        if (this.pending.get(file) !== pending) throw new Error("Room changed.");
        pending.notified = false;
        const response = await backend({ ...request, action });
        if (this.pending.get(file) !== pending) throw new Error("Room changed.");
        const lock = response.lock;
        if (response.status === "acquired" && valid(lock) && lock.ownerId === request.ownerId &&
            lock.path === file && lock.requestId === request.requestId && lock.expiresAt > Date.now()) {
          this.owned.set(file, lock);
          if (signal.aborted) {
            await this.release(lock);
            signal.throwIfAborted();
          }
          return lock;
        }
        if (response.status === "waiting" && action === "acquire") onWait?.();
        // The previous grant can still be expiring following an uncertain handoff.
        action = response.status === "waiting" ? "poll" : "acquire";
        const fallback = this.hasLockEvents && action==="poll" ? 3000 : 650;
        await this.waitForGrant(pending,signal,Math.min(fallback,deadline-Date.now()));
      }
      throw new Error("Timed out waiting for the other writer.");
    } catch (error) {
      void backend({ ...request, action: "cancel" }).catch(() => {});
      throw error;
    } finally {
      if (this.pending.get(file) === pending) this.pending.delete(file);
    }
  }

  abandon(lock: FileLock): void {
    if (this.owned.get(lock.path) === lock) this.owned.delete(lock.path);
  }

  async release(lock: FileLock): Promise<void> {
    if (!this.backend || !this.owns(lock)) throw new Error("Cannot release a stale lease.");
    this.abandon(lock);
    const res = await this.backend({ ...lock, action: "release" });
    if (res.status !== "released") throw new Error("Release was not confirmed.");
  }

  private tick(): void {
    const backend = this.backend;
    if (!backend) return;
    for (const lock of this.owned.values()) {
      if (!this.owns(lock)) { this.abandon(lock); continue; }
      if (this.renewing.has(lock) || lock.expiresAt - Date.now() > 20_000) continue;
      this.renewing.add(lock);
      void backend({ ...lock, action: "renew" }).then(res => {
        if (!this.owns(lock)) return;
        if (res.status === "renewed" && valid(res.lock) && res.lock.fencingToken === lock.fencingToken &&
            res.lock.requestId === lock.requestId) lock.expiresAt = res.lock.expiresAt;
        else this.abandon(lock);
      }).catch(() => {}).finally(() => this.renewing.delete(lock));
    }
  }
}
