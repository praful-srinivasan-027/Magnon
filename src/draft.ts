import { Snapshot, snapshot, validPath } from "./syncFiles";
import { ensure, Proposal } from "./projectState";

export type FileView = {list():string[]; read(file:string):Promise<Snapshot>};
export type Edit = Proposal & {content:string|null};
export const PROJECT_LIMIT = 64 * 1024 * 1024;

export async function capture(view:FileView, signal:AbortSignal):Promise<Map<string,Snapshot>> {
  const result = new Map<string,Snapshot>();
  let bytes = 0;
  for (const file of view.list()) {
    signal.throwIfAborted();
    const value = await view.read(file);
    ensure(validPath(file) && value.content !== null,"The workspace changed during capture. Retry.");
    bytes += Buffer.byteLength(value.content);
    ensure(bytes <= PROJECT_LIMIT,"The project copy exceeds 64 MiB.");
    result.set(file,value);
  }
  return result;
}

// The draft has no filesystem or publication capability. The broker supplies a
// fresh authoritative read while holding a lease for every proposed edit.
export class Draft implements FileView {
  private readonly edits = new Map<string,Snapshot>();
  private bytes = 0;
  constructor(private readonly original:ReadonlyMap<string,Snapshot>) {}

  list():string[] {
    return [...new Set([...this.original.keys(),...this.edits.keys()])]
      .filter(file=>this.edits.get(file)?.content !== null).sort();
  }

  async read(file:string) {
    return this.edits.get(file) ?? this.original.get(file) ?? snapshot(null);
  }

  locked(file:string, latest:Snapshot) {
    ensure(latest.version === (this.original.get(file)?.version ?? "missing"),
      "Stale edit. " + file + " changed after this task started. Restart it against the new version.");
    return this.read(file);
  }

  stage(file:string, value:Snapshot) {
    ensure(validPath(file),"Unsupported file.");
    const bytes = this.bytes + Buffer.byteLength(value.content ?? "") - Buffer.byteLength(this.edits.get(file)?.content ?? "");
    ensure(bytes <= PROJECT_LIMIT,"Draft exceeds 64 MiB.");
    if (value.version === (this.original.get(file)?.version ?? "missing")) this.edits.delete(file);
    else {
      ensure(this.edits.size < 256 || this.edits.has(file),"Draft exceeds 256 files.");
      const key = file.normalize().toLowerCase();
      ensure(![...this.edits.keys()].some(name=>name !== file && name.normalize().toLowerCase() === key),"File case conflict.");
      this.edits.set(file,value);
    }
    this.bytes = bytes - (this.edits.has(file) ? 0 : Buffer.byteLength(value.content ?? ""));
  }

  changes():Edit[] {
    return [...this.edits].map(([path,value])=>({path,base:this.original.get(path)?.version ?? "missing",...value}));
  }
}

// Preflight the entire set before the first publication. The broker repeats the
// base check under a fresh grant. Retrying after a partial commit is idempotent.
export async function integrate(edits:Edit[], read:(file:string)=>Promise<Snapshot>,
  publish:(edit:Edit)=>Promise<void>, signal:AbortSignal):Promise<number> {
  const pending:Edit[] = [];
  for (const edit of edits) {
    signal.throwIfAborted();
    ensure(validPath(edit.path) && snapshot(edit.content).version === edit.version,"Invalid change.");
    const current = await read(edit.path);
    if (current.version === edit.version) continue;
    ensure(current.version === edit.base,"Stale edit. " + edit.path + " changed. Review the new version before retrying.");
    pending.push(edit);
  }
  for (const [index,edit] of pending.entries()) {
    signal.throwIfAborted();
    try { await publish(edit); }
    catch (error) {
      throw new Error(index + " change(s) confirmed before " + edit.path + " stopped. Review and retry. " +
        (error instanceof Error ? error.message : String(error)));
    }
  }
  return pending.length;
}
