import type { Attachment } from "./attachments";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type Cli = "codex" | "agy" | "claude" | "gemini";
export function windowsAgyPaths(local: string | undefined, home: string, search: string): string[] {
  const dirs = [
    ...(local ? [path.win32.join(local, "agy", "bin")] : []),
    path.win32.join(home, ".gemini", "bin"),
    ...search.split(";").map(dir => dir.trim().replace(/^"|"$/g,""))
  ];
  return [...new Set(dirs.filter(dir => /^[a-z]:[\\/]/i.test(dir)).map(dir => path.win32.join(dir,"agy.exe")))];
}

export async function installedCLI(name: Cli, codexExtension?: string): Promise<string | undefined> {
  if (process.platform === "win32" && name === "agy") {
    for (const exe of windowsAgyPaths(process.env.LOCALAPPDATA,os.homedir(),process.env.PATH ?? "")) {
      try {
        const resolved = await fs.realpath(exe);
        if ((await fs.stat(resolved)).isFile() && resolved.toLowerCase().endsWith(".exe")) return resolved;
      } catch { /* Continue searching local installation directories. */ }
    }
    return;
  }
  if (process.platform !== "darwin") return;
  const paths = ["/usr/local/bin","/opt/homebrew/bin",path.join(os.homedir(),".local/bin"),
    ...process.env.PATH?.split(path.delimiter).filter(p => path.isAbsolute(p)) ?? []].map(dir => path.join(dir,name));
  if (name === "agy") paths.unshift(path.join(os.homedir(), ".gemini", "bin", "agy"));
  if (name === "codex") {
    paths.unshift("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
    if (codexExtension) paths.push(path.join(codexExtension, "bin", process.arch === "arm64" ? "macos-aarch64" : "macos-x86_64", "codex"));
  }
  for (const item of paths) {
    try {
      await fs.access(item, fs.constants.X_OK);
      return await fs.realpath(item);
    } catch { /* Try the next installation. */ }
  }
}

// Seatbelt applies to the CLI and children. Antigravity also maintains a
// separate state folder and uses the system Keychain helper for authentication.
export function macProfile(agy: boolean): string {
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "SCRATCH")) (literal "/dev/null"))
${agy ? '(allow file-write* (subpath (param "AGYSTATE")))' : ''}
(deny file-read* file-write* (subpath (param "PROJECT")))
(deny file-read* (literal (param "CODEXCONFIG")) (literal (param "CLAUDECONFIG"))
  (literal (param "GEMINICONFIG")) (literal (param "AGYCONFIG")))
(deny appleevent-send)
(deny process-exec)
(allow process-exec (literal (param "CLI")) ${agy ? '(literal "/usr/bin/security")' : '(literal "/usr/bin/env") (literal (param "NODE"))'})
${agy ? '' : '(deny process-fork (with no-report))'}
`;
}

export const agySettings = {
  toolPermission:"strict", allowNonWorkspaceAccess:false,
  permissions:{deny:["read_file(*)","write_file(*)","command(*)","mcp(*)","read_url(*)","execute_url(*)"]}
};

export function agyResponse(transcript: string): string {
  const events = transcript.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const init = events.find(e => e.event === "init")?.init;
  if (init?.permission_mode !== "strict") throw new Error("Antigravity did not confirm strict permissions.");
  const result = events.find(e => e.event === "result")?.result;
  if (result?.status !== "SUCCESS" || typeof result.response !== "string") throw new Error("Antigravity did not return a completed answer.");
  return result.response.trim();
}

export type CodexModel = { id: string; name: string; priority: number; supportsLow:boolean };

export function parseCodexModels(json: string): CodexModel[] {
  const catalog = JSON.parse(json) as { models?: unknown[] };
  if (!Array.isArray(catalog.models)) throw new Error("Invalid Codex model catalog.");
  const seen = new Set<string>();
  return catalog.models.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const m = entry as Record<string, unknown>;
    if (m.visibility !== "list" || typeof m.slug !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(m.slug) ||
        seen.has(m.slug)) return [];
    seen.add(m.slug);
    return [{id:m.slug, name:typeof m.display_name === "string" ? m.display_name : m.slug,
      supportsLow:Array.isArray(m.supported_reasoning_levels) && m.supported_reasoning_levels.some(level=>level?.effort==="low"),
      priority:typeof m.priority === "number" ? m.priority : 999}];
  }).sort((a,b) => a.priority - b.priority);
}

let catalogCache:{exe:string;until:number;models:Promise<CodexModel[]>}|undefined;
export function codexModels(executable:string):Promise<CodexModel[]> {
  if (catalogCache?.exe===executable && Date.now()<catalogCache.until) return catalogCache.models;
  const models = loadCatalog(executable);
  catalogCache = {exe:executable,until:Date.now()+60000,models};
  return models;
}

async function loadCatalog(executable: string): Promise<CodexModel[]> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(),"agent-models-"));
  try {
    const {stdout} = await promisify(execFile)(executable, ["debug","models","--bundled"], {
      cwd:scratch, timeout:10000, maxBuffer:8*1024*1024,
      env:{HOME:scratch, CODEX_HOME:scratch, PATH:"/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"}
    });
    return parseCodexModels(stdout);
  } catch { return []; }
  finally { await fs.rm(scratch,{recursive:true,force:true}); }
}

export async function isolated(name: Cli, executable: string, workspace: string, prompt: string, signal: AbortSignal, model?: string, onActivity?: (bytes: number) => void, images:Attachment[] = []): Promise<string> {
  const windows = process.platform === "win32" && name === "agy";
  if (!windows && process.platform !== "darwin") throw new Error("Use a VS Code language model on this platform.");
  const root = await fs.realpath(workspace);
  const home = os.homedir();
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"agent-collab-")));
  try {
    const inside = (child: string) => {
      const relative = path.relative(root,child);
      return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    };
    if (inside(scratch) || inside(executable)) throw new Error("The runner must be outside your workspace.");
    // Keep CLI logs, cache, history, and temporary state separate. The sandbox
    // permits reading the existing sign-in through a link, never writing its target.
    const state = path.join(scratch, "state");
    await fs.mkdir(state, {mode:0o700});
    if (name === "codex") {
      const signIn = path.join(process.env.CODEX_HOME || path.join(home,".codex"),"auth.json");
      await fs.symlink(signIn, path.join(state, "auth.json"));
    }
    const params: Record<string,string> = {
      PROJECT:root, SCRATCH:scratch, CLI:executable, NODE:await fs.realpath("/usr/local/bin/node").catch(() => "/opt/homebrew/bin/node"),
      CODEXCONFIG:path.join(home,".codex/config.toml"), CLAUDECONFIG:path.join(home,".claude.json"),
      GEMINICONFIG:path.join(home,".gemini/settings.json"), AGYCONFIG:path.join(home,".gemini/config/mcp_config.json")
    };
    // agy uses Apple's Keychain client for its existing sign-in. Give it a
    // writable CLI state directory and restrict execution to agy and that helper.
    if (name === "agy" && !windows) {
      const statePath = path.join(home, ".gemini", "antigravity-cli");
      params.AGYSTATE = await fs.realpath(statePath).catch(() => {
        throw new Error("Sign in to Antigravity CLI using agy in a terminal, then retry.");
      });
      if (params.AGYSTATE !== statePath || root === statePath || root.startsWith(statePath+path.sep) || statePath.startsWith(root+path.sep)) {
        throw new Error("Antigravity needs a separate, unlinked state folder outside the project.");
      }
    }
    const imageArgs:string[] = [];
    if (name === "codex") {
      for (const [index,image] of images.entries()) {
        if (!image.image || ![".png",".jpg",".jpeg",".webp"].includes(image.extension ?? "")) throw new Error("Invalid image.");
        const file = path.join(scratch,"image-"+index+image.extension);
        await fs.writeFile(file,image.image,{mode:0o600});
        imageArgs.push("--image",file);
      }
    }
    const policy = macProfile(name === "agy");
    const args = name === "codex" ? ["exec","--ephemeral","--skip-git-repo-check","--ignore-user-config","--ignore-rules",
      ...(model ? ["--model",model] : []),...imageArgs,"--sandbox","read-only","--disable","shell_tool","--disable","multi_agent","--color","never","-"] :
      name === "agy" ? ["--input-format","stream-json","--output-format","stream-json","--disable-slash-commands",
        "--settings",JSON.stringify(agySettings), "--print-timeout","180s", ...(windows ? ["--sandbox"] : [])] :
      name === "claude" ? ["-p","--tools","","--strict-mcp-config","--mcp-config",'{"mcpServers":{}}',"--no-session-persistence"] :
      ["-p",prompt];
    signal.throwIfAborted();
    return await new Promise<string>((resolve,reject) => {
      const child = spawn(windows ? executable : "/usr/bin/sandbox-exec", windows ? args : [
        ...Object.entries(params).flatMap(([key,value])=>["-D",key+"="+value]),"-p",policy,executable,...args
      ], {cwd:scratch, windowsHide:true, env:windows ? {
        USERPROFILE:home, HOME:home, LOCALAPPDATA:process.env.LOCALAPPDATA, APPDATA:process.env.APPDATA,
        SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:scratch,TMP:scratch,NO_COLOR:"1"
      } : {HOME:home, TMPDIR:scratch, PATH:"/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", LANG:"en_US.UTF-8",
        NO_COLOR:"1", CODEX_HOME:state, CODEX_SQLITE_HOME:state}, stdio:"pipe", timeout:200_000, killSignal:"SIGKILL", signal});
      let output = "", diagnostic = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        output += chunk;
        onActivity?.(Buffer.byteLength(output));
        if (output.length > 512_000) child.kill("SIGKILL");
      });
      child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-4096); });
      child.once("error", reject);
      child.stdin.on("error", () => {});
      child.stdin.end(name === "agy" ? JSON.stringify({event:"user",message:{content:prompt}})+"\n" : name === "codex" || name === "claude" ? prompt : "");
      child.once("close", status => {
        if (name === "agy" && /authentication required|authentication failed|run .agy. to log in/i.test(diagnostic + output)) {
          reject(new Error("Sign in to Antigravity CLI using agy in a terminal, then retry."));
        } else if (status === 0 && output.trim()) {
          try { resolve(name === "agy" ? agyResponse(output) : output.trim()); }
          catch (error) { reject(error); }
        }
        else reject(new Error(/sandbox_apply|sandbox-exec|Operation not permitted/.test(diagnostic)
          ? "The agent could not run inside the sandbox. Choose a VS Code model."
          : name + " returned no usable answer. Check its sign-in or choose a VS Code model."));
      });
    });
  } finally { await fs.rm(scratch,{recursive:true,force:true}); }
}
