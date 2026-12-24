import * as vscode from "vscode";
import * as path from "node:path";
import * as net from "node:net";
import * as fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { runtimes } from "./checkpoints";
import { ensure } from "./projectState";
import { Snapshot } from "./syncFiles";
import type { WorkspaceSync } from "./workspaceSync";

function listening(port:number) {
  return new Promise<boolean>(resolve=>{
    const socket = net.createConnection({host:"localhost",port,autoSelectFamily:true});
    const finish = (ok:boolean)=>{socket.destroy(); resolve(ok);};
    socket.setTimeout(400,()=>finish(false));
    socket.once("connect",()=>finish(true));
    socket.once("error",()=>finish(false));
  });
}

export class Preview implements vscode.Disposable {
  private execution?:vscode.TaskExecution;
  private port?:number;
  private busy = false;
  private readonly end:vscode.Disposable;
  constructor(private readonly state:vscode.Memento) {
    this.end = vscode.tasks.onDidEndTask(event=>{
      if (this.execution === event.execution) this.execution = undefined;
    });
  }

  dispose() { this.end.dispose(); this.execution?.terminate(); }

  private task(folder:vscode.WorkspaceFolder,cwd:string,args:string[]) {
    const task = new vscode.Task({type:"agent-collab",args},folder,"npm "+args.join(" "),"Agent Collaboration",
      new vscode.ShellExecution("npm",args,{cwd}),[]);
    task.presentationOptions = {reveal:vscode.TaskRevealKind.Always,panel:vscode.TaskPanelKind.Dedicated};
    return task;
  }

  private async install(task:vscode.Task) {
    await new Promise<void>((resolve,reject)=>{
      const done = vscode.tasks.onDidEndTaskProcess(event=>{
        if (event.execution.task !== task && event.execution !== execution) return;
        done.dispose();
        if (event.exitCode === 0) resolve();
        else reject(new Error("Dependency installation stopped. See the task terminal."));
      });
      let execution:vscode.TaskExecution | undefined;
      void vscode.tasks.executeTask(task).then(value=>{execution=value;},error=>{done.dispose(); reject(error);});
    });
  }

  async run(sync:WorkspaceSync) {
    ensure(vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.length === 1 && sync.ready,"Connect a trusted project folder first.");
    if (this.execution) {
      const action = await vscode.window.showQuickPick(["Open in browser","Stop preview"],{title:"Local preview"});
      if (action === "Stop preview") this.execution?.terminate();
      if (action === "Open in browser" && this.port) await this.open(this.port);
      return;
    }
    ensure(!this.busy,"A preview is already starting.");
    this.busy = true;
    try { await this.start(sync,vscode.workspace.workspaceFolders[0]); }
    finally { this.busy = false; }
  }

  private open(port:number) {
    return vscode.env.openExternal(vscode.Uri.parse("http://localhost:"+port));
  }

  private async start(sync:WorkspaceSync, folder:vscode.WorkspaceFolder) {
    const room = sync.projectSync;
    ensure(room?.ready && !room.issues.length,"Repair sync before starting a preview.");
    const files = new Map<string,Snapshot>();
    for (const name of sync.list()) {
      if (/(^|\/)package(-lock)?\.json$/.test(name)) files.set(name,await sync.read(name));
    }
    const choices = runtimes(files).flatMap(app=>app.scripts.map(script=>({
      label:"npm run "+script,description:app.file,app,script,
      detail:JSON.parse(files.get(app.file)!.content!).scripts[script] as string
    })));
    ensure(choices.length,"No shared package.json has an npm dev, start or preview script.");
    const picked = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices,{title:"Choose a local preview"});
    if (!picked) return;
    const {app,script} = picked;
    const dir = path.posix.dirname(app.file);
    const cwd = path.resolve(folder.uri.fsPath,dir);
    const lock = path.posix.join(dir,"package-lock.json");
    const key = "preview.installed/"+app.file;
    const signature = files.get(app.file)!.version+"/"+(files.get(lock)?.version ?? "");
    const present = await fs.stat(path.join(cwd,"node_modules")).then(s=>s.isDirectory(),()=>false);
    const changed = !present || this.state.get(key) !== signature;
    const guess = picked.detail.match(/(?:--port[ =]|PORT=)(\d{1,5})\b/)?.[1] ??
      (/\bvite\b/.test(picked.detail) ? script === "preview" ? "4173" : "5173" : "3000");
    const input = await vscode.window.showInputBox({title:"Open preview on localhost",value:guess,
      prompt:"Port used by "+picked.label+" in "+dir+". This does not change the app's port.",
      validateInput:s=>/^\d{1,5}$/.test(s) && +s>0 && +s<=65535 ? undefined : "Choose a port from 1 to 65535."});
    if (!input) return;
    const port = Number(input);
    ensure(!await listening(port),"Port "+port+" is already in use. Check the terminal or choose a different port.");
    const args = app.install.split(" ").slice(1);
    const install = "Install and run";
    const action = await vscode.window.showWarningMessage("Run this project on your computer?",{modal:true,detail:[
      cwd,app.node ? "Required Node range: "+app.node : "Node version unspecified",
      picked.label+" → "+picked.detail,
      (changed ? "Dependencies are missing or unverified. " : "")+"Install with "+app.install+" first, or use your current dependencies.",
      "These tasks run outside the agent sandbox with your account and network access. npm can run lifecycle scripts. npm ci replaces node_modules. Only run code you trust."
    ].filter(Boolean).join("\n\n")},...(changed ? [install,"Run only"] : ["Run only",install]));
    if (!action) return;
    const verify = async()=>{
      room.signal.throwIfAborted();
      for (const file of [app.file,lock]) {
        if ((await sync.read(file)).version !== (files.get(file)?.version ?? "missing")) {
          throw new Error(file+" changed. Review it and start preview again.");
        }
      }
    };
    await verify();
    if (action === install) {
      await this.install(this.task(folder,cwd,args));
      await verify();
      await this.state.update(key,signature);
    }
    room.signal.throwIfAborted();
    this.port = port;
    const execution = this.execution = await vscode.tasks.executeTask(this.task(folder,cwd,["run",script]));
    for (let i=0;i<60 && this.execution===execution;i++) {
      await delay(500);
      if (await listening(port) && this.execution===execution) { await this.open(port); return; }
    }
    if (this.execution===execution) void vscode.window.showInformationMessage("Preview started. Check the task terminal for the server URL.");
  }
}
