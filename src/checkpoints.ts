import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PROJECT_LIMIT } from "./draft";
import { ensure, ProjectData, projectData } from "./projectState";
import { MAX_SYNC_FILE_BYTES, Snapshot, snapshot, validPath } from "./syncFiles";

export type Checkpoint = {
  files:Map<string,Snapshot>;
  drafts:Map<string,Snapshot>;
  project:ProjectData;
  label:string;
  runtime:Runtime[];
};
export type Runtime = {file:string; node:string; install:string; scripts:string[]};
export type Destination = {remote:string; project:string};
export type Entry = {id:string; label:string; date:string};
const prefix = "refs/heads/agent-collab/";
const oid = /^[0-9a-f]{40}$/;
const projectName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const metadata = "project.json";
const maxMeta = 6*1024*1024;

export function runtimes(files:ReadonlyMap<string,Snapshot>):Runtime[] {
  const result:Runtime[] = [];
  for (const [file,value] of files) {
    if (path.posix.basename(file) !== "package.json" || !value.content) continue;
    try {
      const data = JSON.parse(value.content);
      const scripts = ["dev","start","preview"].filter(name=>typeof data?.scripts?.[name] === "string");
      if (!scripts.length) continue;
      const lock = path.posix.join(path.posix.dirname(file),"package-lock.json");
      result.push({file,node:typeof data.engines?.node === "string" ? data.engines.node.slice(0,80) : "",
        install:files.has(lock) ? "npm ci" : "npm install --package-lock=false",scripts});
    } catch { /* A malformed package is not runnable. */ }
  }
  return result;
}

export function checkRemote(remote:string) {
  ensure(!/[\x00-\x1f]/.test(remote) && remote.length <= 2048,"Invalid Git remote.");
  if (path.isAbsolute(remote) || /^git@[a-zA-Z0-9.-]+:[\w./-]+$/.test(remote)) return remote;
  let url:URL;
  try { url = new URL(remote); } catch { throw new Error("Use an HTTPS or SSH Git remote, or a local repository."); }
  ensure((url.protocol === "https:" && !url.username || url.protocol === "ssh:" && url.username === "git") &&
    url.hostname && !url.password && !url.search && !url.hash,"Use a Git URL without embedded credentials.");
  return remote;
}

function git(cwd:string,args:string[],signal:AbortSignal,input?:string,limit=1024*1024):Promise<Buffer> {
  signal.throwIfAborted();
  const env = {...process.env,GIT_TERMINAL_PROMPT:"0"};
  for (const name of ["GIT_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","GIT_OBJECT_DIRECTORY","GIT_COMMON_DIR","GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete (env as NodeJS.ProcessEnv)[name];
  }
  return new Promise((resolve,reject)=>{
    const child = execFile("git",["-c","core.hooksPath="+os.devNull,"-c","core.autocrlf=false",
      "-c","protocol.ext.allow=never","-c","commit.gpgSign=false",...args],
      {cwd,signal,env,timeout:120000,maxBuffer:limit,encoding:"buffer",windowsHide:true},
      (error,stdout)=>{
        if (error) {
          // Git diagnostics can contain a credential helper's URL.
          reject(signal.aborted ? signal.reason : new Error("Git " + args[0] + " failed. Check repository access, Git credentials and the checkpoint history."));
        } else resolve(stdout);
      });
    child.stdin?.on("error",()=>{});
    child.stdin?.end(input);
  });
}

async function temporary<T>(signal:AbortSignal, fn:(dir:string)=>Promise<T>):Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"collab-checkpoint-"));
  try {
    await git(dir,["init","-q","--template="],signal);
    return await fn(dir);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
}

export async function origin(folder:string, signal:AbortSignal) {
  try { return checkRemote((await git(folder,["remote","get-url","origin"],signal)).toString().trim()); }
  catch { signal.throwIfAborted(); return ""; }
}

export async function projects(remote:string, signal:AbortSignal) {
  return temporary(signal,async dir=>{
    const output = await git(dir,["ls-remote","--heads","--",checkRemote(remote),prefix+"*"],signal);
    return output.toString().trim().split("\n").flatMap(line=>{
      const [id,ref] = line.split("\t");
      const name = ref?.slice(prefix.length);
      return oid.test(id) && ref?.startsWith(prefix) && projectName.test(name) ? [{id,name}] : [];
    });
  });
}

async function fetchHead(dir:string,dest:Destination,signal:AbortSignal) {
  ensure(projectName.test(dest.project),"Invalid project name.");
  await git(dir,["fetch","--quiet","--no-tags","--depth=50","--",checkRemote(dest.remote),prefix+dest.project],signal);
  const history = await git(dir,["log","--first-parent","-50","--format=%H%x09%cI%x09%s","FETCH_HEAD"],signal);
  return history.toString().trim().split("\n").map(line=>{
    const [id,date,label] = line.split("\t");
    ensure(oid.test(id),"Invalid Git history.");
    return {id,date,label:label?.slice(0,160) ?? ""};
  });
}

export function history(dest:Destination,signal:AbortSignal):Promise<Entry[]> {
  return temporary(signal,dir=>fetchHead(dir,dest,signal));
}

function validate(cp:Checkpoint) {
  ensure(typeof cp.label === "string" && cp.label.trim() && cp.label.length <= 160 && !/[\x00-\x1f]/.test(cp.label),"Invalid checkpoint name.");
  ensure(cp.files.size <= 10000,"Too many files.");
  const project = projectData(cp.project,validPath);
  const required = new Set(project.tasks.flatMap(t=>t.changes.map(c=>c.version)).filter(v=>v !== "missing"));
  ensure(required.size === cp.drafts.size,"Incomplete checkpoint drafts.");
  const names = new Set<string>();
  let size = 0;
  for (const [name,value] of cp.files) {
    const key = name.normalize().toLowerCase();
    ensure(validPath(name) && !names.has(key),"Unsafe or duplicate workspace path.");
    names.add(key);
    ensure(value.content !== null && snapshot(value.content).version === value.version,"Invalid checkpoint file.");
    size += Buffer.byteLength(value.content);
  }
  for (const name of names) {
    let parent = path.posix.dirname(name);
    while (parent !== ".") {
      ensure(!names.has(parent),"File and directory conflict.");
      parent = path.posix.dirname(parent);
    }
  }
  for (const [hash,value] of cp.drafts) {
    ensure(required.has(hash) && value.content !== null && snapshot(value.content).version === hash,"Invalid checkpoint draft.");
    size += Buffer.byteLength(value.content);
  }
  ensure(size <= PROJECT_LIMIT,"Checkpoint exceeds 64 MiB including drafts.");
  return project;
}

// Work in a disposable repository. The user's checkout, Git index, and HEAD
// never participate in creating or reading checkpoints.
export function save(dest:Destination, expected:string|undefined, cp:Checkpoint, signal:AbortSignal) {
  return temporary(signal,async dir=>{
    ensure(projectName.test(dest.project),"Use lowercase letters, numbers, hyphens and underscores.");
    checkRemote(dest.remote);
    const project = validate(cp);
    if (expected) {
      ensure(oid.test(expected) && (await fetchHead(dir,dest,signal))[0].id === expected,"Another checkpoint was saved. Reload the history.");
    }
    const info = JSON.stringify({format:1,label:cp.label,project,runtime:runtimes(cp.files),
      files:[...cp.files].map(([name,value])=>[name,value.version])},null,2);
    ensure(Buffer.byteLength(info)<=maxMeta,"Checkpoint metadata is too large.");
    await fs.writeFile(path.join(dir,metadata),info,{flag:"wx"});
    for (const [folder,map] of [["workspace",cp.files],["drafts",cp.drafts]] as const) {
      for (const [name,value] of map) {
        signal.throwIfAborted();
        const target = path.join(dir,folder,name);
        await fs.mkdir(path.dirname(target),{recursive:true});
        await fs.writeFile(target,value.content!,{flag:"wx"});
      }
    }
    await git(dir,["add","--force","--all","--","."],signal);
    const tree = (await git(dir,["write-tree"],signal)).toString().trim();
    const commit = (await git(dir,["-c","user.name=Agent Collaboration","-c","user.email=agent@localhost",
      "commit-tree",tree,...(expected ? ["-p",expected] : []),"-m",cp.label],signal)).toString().trim();
    ensure(oid.test(commit),"Could not build the checkpoint.");
    // Round-trip hashes before publishing, including on CRLF-configured systems.
    await decode(dir,commit,signal);
    const ref = prefix+dest.project;
    await git(dir,["push","--quiet","--force-with-lease="+ref+":"+(expected ?? ""),"--",dest.remote,commit+":"+ref],signal);
    return commit;
  });
}

export function load(dest:Destination, id:string, signal:AbortSignal):Promise<Checkpoint> {
  return temporary(signal,async dir=>{
    const entries = await fetchHead(dir,dest,signal);
    ensure(entries.some(e=>e.id===id),"Checkpoint is no longer in the recent history.");
    return decode(dir,id,signal);
  });
}

async function decode(dir:string,id:string,signal:AbortSignal):Promise<Checkpoint> {
  const rows = await git(dir,["ls-tree","-rlz",id],signal,undefined,12*1024*1024);
  const decoder = new TextDecoder("utf8",{fatal:true,ignoreBOM:true});
  let total = 0;
  const entries = decoder.decode(rows).split("\0").filter(Boolean).map(line=>{
    const match = /^100644 blob ([0-9a-f]{40}) +([0-9]+)\t(.+)$/.exec(line);
    ensure(match,"Checkpoints must contain regular files only.");
    const [,hash,length,name] = match;
    const size = Number(length);
    total += size;
    ensure(size <= (name===metadata ? maxMeta : MAX_SYNC_FILE_BYTES) && total <= PROJECT_LIMIT+maxMeta,"Oversized checkpoint.");
    return {hash,size,name};
  });
  ensure(entries.length && entries.length <= 35601,"Invalid checkpoint tree.");
  const data = await git(dir,["cat-file","--batch"],signal,entries.map(e=>e.hash+"\n").join(""),total+entries.length*100);
  const files = new Map<string,Snapshot>(), drafts = new Map<string,Snapshot>();
  let offset = 0, meta;
  for (const {name,hash,size} of entries) {
    const header = hash+" blob "+size+"\n";
    ensure(data.toString("ascii",offset,offset+header.length)===header,"Invalid blob.");
    offset += header.length;
    const content = decoder.decode(data.subarray(offset,offset+size));
    offset += size+1;
    if (name === metadata) meta = JSON.parse(content);
    else if (name.startsWith("workspace/")) files.set(name.slice(10),snapshot(content));
    else if (name.startsWith("drafts/")) drafts.set(name.slice(7),snapshot(content));
    else throw new Error("Unexpected checkpoint entry.");
  }
  ensure(meta?.format === 1 && Array.isArray(meta.files) && meta.files.length === files.size,"Invalid checkpoint metadata.");
  for (const [name,hash] of meta.files) ensure(files.get(name)?.version === hash,"Checkpoint hash mismatch.");
  ensure(new Set(meta.files.map((item:string[])=>item[0])).size === files.size,"Duplicate checkpoint entry.");
  const cp = {files,drafts,project:meta.project,label:meta.label,runtime:runtimes(files)};
  cp.project = validate(cp);
  return cp;
}
