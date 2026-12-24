import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { FileView } from "./draft";

const profile = `(version 1)
(allow default)
(deny file-read* (subpath (param "HOME_DIR")) (subpath (param "PROJECT")))
(deny file-write*)
(allow file-write* (subpath (param "SCRATCH")) (literal "/dev/null"))
(deny network*)
(deny appleevent-send)
`;

export async function runWorkspaceCommand(command:string, sync:FileView, signal:AbortSignal):Promise<string> {
  if (process.platform !== "darwin") throw new Error("Isolated commands currently require macOS.");
  if (!command.trim() || command.length > 2000 || command.includes("\0")) throw new Error("Invalid command.");
  const approval = await vscode.window.showWarningMessage("Run command in a temporary workspace copy?",
    {modal:true,detail:command + "\nNetwork access is disabled. Changes in the temporary copy are discarded."}, "Run command");
  if (!approval) return "Command declined by the user.";
  signal.throwIfAborted();
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"collab-command-")));
  const project = path.join(scratch,"project");
  try {
    const root = await fs.realpath(vscode.workspace.workspaceFolders![0].uri.fsPath);
    if (scratch.startsWith(root + path.sep)) throw new Error("Temporary folder must be outside the workspace.");
    await fs.mkdir(project);
    let bytes = 0;
    for (const file of sync.list()) {
      signal.throwIfAborted();
      const current = await sync.read(file);
      if (current.content === null) continue;
      bytes += Buffer.byteLength(current.content);
      if (bytes > 64 * 1024 * 1024) throw new Error("Workspace copy exceeds 64 MiB.");
      const target = path.join(project,file);
      await fs.mkdir(path.dirname(target),{recursive:true});
      await fs.writeFile(target,current.content);
    }
    signal.throwIfAborted();
    return await new Promise<string>((resolve,reject)=>{
      const child = spawn("/usr/bin/sandbox-exec",[
        "-D","HOME_DIR="+os.homedir(),"-D","PROJECT="+root,"-D","SCRATCH="+scratch,
        "-p",profile,"/bin/sh","-c",command
      ],{cwd:project,detached:true,env:{HOME:scratch,TMPDIR:scratch,PATH:"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",LANG:"en_US.UTF-8"},
        stdio:["ignore","pipe","pipe"]});
      let output = "", stopped = false;
      const stop = () => {
        stopped = true;
        if (child.pid) { try { process.kill(-child.pid,"SIGKILL"); } catch { /* Already exited. */ } }
      };
      const timer = setTimeout(stop,60000);
      signal.addEventListener("abort",stop,{once:true});
      if (signal.aborted) stop();
      const collect = (chunk:Buffer) => {
        if (output.length < 12000) output += chunk.toString("utf8").slice(0,12000-output.length);
      };
      child.stdout.on("data",collect);
      child.stderr.on("data",collect);
      child.once("error",reject);
      child.once("close",code=>{
        clearTimeout(timer);
        signal.removeEventListener("abort",stop);
        if (signal.aborted) reject(signal.reason);
        else resolve(JSON.stringify({exitCode:code,stopped,output}));
      });
    });
  } finally { await fs.rm(scratch,{recursive:true,force:true}); }
}
