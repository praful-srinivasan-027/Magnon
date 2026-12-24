import * as vscode from "vscode";
import { CheckpointUI } from "./checkpointUI";
import { Project } from "./project";
import { ensure, ProjectTask } from "./projectState";
import { chatModels, ModelChoice } from "./harness";
import { Preview } from "./preview";
import { Reviews } from "./review";
import type { Checkpoint } from "./checkpoints";
import type { CollaborationSession } from "./session";
import type { WorkspaceSync } from "./workspaceSync";
import type { FileLockManager } from "./locks";
import type { RoomChat } from "./roomChat";
import type { WriteBroker } from "./writeBroker";

type Row = {label:string;icon:string;description?:string;detail?:string;run?:()=>Promise<unknown>|void;children?:Row[]};
type Member = {peerId:string;name:string;online:boolean};
const icons = {open:"circle-outline",running:"sync~spin",review:"git-pull-request",done:"pass"};
const message = (error:unknown)=>error instanceof Error ? error.message : String(error);

export class ProjectView implements vscode.TreeDataProvider<Row> {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  private readonly reviews = new Reviews();
  private readonly checkpoints:CheckpointUI;
  private readonly preview:Preview;
  private readonly view:vscode.TreeView<Row>;
  private tasks:ProjectTask[] = [];
  private members:Member[] = [];
  private lockRevision = 0;
  private activity:{locks:{path:string;ownerId:string;expiresAt:number}[];waiting:{path:string;ownerId:string}[]} = {locks:[],waiting:[]};
  private timer?:ReturnType<typeof setTimeout>;
  private error = "";
  private generation = 0;
  private loading = false;
  private room?:string;
  private refreshBoard = false;
  private refreshLocks = false;

  constructor(context:vscode.ExtensionContext,private readonly session:CollaborationSession,
    private readonly sync:WorkspaceSync,private readonly locks:FileLockManager,private readonly chat:RoomChat,
    private readonly broker:()=>WriteBroker|undefined,host:(cp:Checkpoint)=>Promise<void>) {
    this.checkpoints = new CheckpointUI(context.workspaceState,this.reviews,host);
    this.preview = new Preview(context.workspaceState);
    this.view = vscode.window.createTreeView("agentCollab.project",{treeDataProvider:this,showCollapseAll:true});
    const actions:Record<string,()=>Promise<unknown>|void> = {
      newTask:()=>this.create(),runTeam:()=>this.team(),preview:()=>this.preview.run(sync),
      saveCheckpoint:()=>this.checkpoints.save(this.live()),restoreFiles:()=>this.checkpoints.rollback(this.live()),
      resumeProject:()=>this.checkpoints.resume(),retrySync:()=>this.retry(),refreshProject:()=>this.refresh()
    };
    for (const [name,fn] of Object.entries(actions)) {
      context.subscriptions.push(vscode.commands.registerCommand("agentCollab."+name,()=>this.handle(fn)));
    }
    context.subscriptions.push(this.view,this.changes,this.reviews,this.preview,
      vscode.commands.registerCommand("agentCollab.row",(row:Row)=>this.handle(row.run)),
      this.view.onDidChangeVisibility(event=>{if(event.visible) this.refresh();}),
      {dispose:()=>{this.generation++;clearTimeout(this.timer);}});
  }

  private async handle(fn?:Row["run"]) {
    try { await fn?.(); }
    catch (error) { void vscode.window.showErrorMessage(message(error)); this.refresh(); }
  }

  private live() {
    const broker = this.broker();
    ensure(broker,"Connect to a group room first.");
    return new Project(this.session,this.sync,broker,()=>this.refresh("board"));
  }

  lockEvent(event:Record<string,unknown>) {
    const {locks,waiting} = event;
    if (!Array.isArray(locks) || !Array.isArray(waiting) ||
      ![...locks,...waiting].every(item=>typeof item?.path==="string" && typeof item.ownerId==="string") ||
      !locks.every(lock=>Number.isSafeInteger(lock.expiresAt))) {
      this.refresh("locks");
      return;
    }
    this.lockRevision++;
    this.activity = {locks,waiting};
    this.changes.fire();
  }

  refresh(kind:"board"|"locks"|"all"|"local"="all") {
    const state = this.session.state;
    const room = state.group && state.status==="connected" ? state.roomId : undefined;
    if (room !== this.room) {
      this.room = room;
      this.generation++;
      this.tasks = [];
      this.members = [];
      this.activity = {locks:[],waiting:[]};
      this.error = "";
    }
    this.changes.fire();
    if (!room || !this.view.visible || !this.sync.ready || !this.broker() || kind==="local") return;
    this.refreshBoard ||= kind!=="locks";
    this.refreshLocks ||= kind!=="board";
    if (this.timer || this.loading) return;
    this.timer = setTimeout(()=>{
      this.timer = undefined;
      const board = this.refreshBoard, locks = this.refreshLocks;
      this.refreshBoard = this.refreshLocks = false;
      this.loading = true;
      void this.load(board,locks,this.generation).finally(()=>{
        this.loading = false;
        if (this.refreshBoard || this.refreshLocks) this.refresh(this.refreshBoard && this.refreshLocks ? "all" : this.refreshBoard ? "board" : "locks");
      });
    },180);
  }

  private async load(board:boolean,locks:boolean,generation:number) {
    try {
      const live = this.live();
      const revision = this.lockRevision;
      const [current,members,activity] = await Promise.all([
        board ? live.board() : undefined,
        board ? this.session.roomRequest({action:"members"},live.signal) : undefined,
        locks ? this.locks.activity() : undefined
      ]);
      if (generation !== this.generation || live.signal.aborted) {
        if (!live.signal.aborted) this.refresh();
        return;
      }
      if (current) { this.tasks = current.tasks; this.error = ""; }
      if (members && Array.isArray(members.members)) this.members = members.members as Member[];
      if (activity && revision===this.lockRevision) this.activity = activity;
    } catch (error) {
      if (generation===this.generation) this.error = message(error);
    }
    this.changes.fire();
  }

  getTreeItem(row:Row) {
    const item = new vscode.TreeItem(row.label,row.children?.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon(row.icon);
    item.description = row.description;
    item.tooltip = row.detail ?? row.label;
    if (row.run) item.command = {command:"agentCollab.row",title:row.label,arguments:[row]};
    return item;
  }

  private name(id:string) {
    return !id ? "Unassigned" : id===this.session.localPeerId ? "You" :
      this.members.find(member=>member.peerId===id)?.name ?? "Member";
  }

  getChildren(parent?:Row):Row[] {
    if (parent) return parent.children ?? [];
    if (!this.room) return [
      {label:"Resume project from Git",icon:"history",run:()=>this.checkpoints.resume()},
      {label:"Room controls",icon:"radio-tower",run:async()=>vscode.commands.executeCommand("agentCollab.showSession")}
    ];
    const issues = this.sync.projectSync?.issues ?? [];
    const rows:Row[] = [];
    if (this.error) rows.push({label:this.error,icon:"warning",description:"Retry",run:()=>this.refresh()});
    if (issues.length || !this.sync.ready) {
      rows.push({label:"Retry sync",icon:"sync",description:issues.length ? issues.length+" need attention" : "Preparing workspace",run:()=>this.retry()});
      for (const issue of issues) rows.push({label:issue.path,icon:"warning",description:"Compare",detail:issue.reason,run:()=>this.repair(issue.path)});
    }
    if (!this.sync.ready) return rows;
    rows.push({label:"New team task",icon:"add",run:()=>this.create()},
      {label:"Run in parallel",icon:"run-all",description:"Choose tasks",run:()=>this.team()});
    const groups = new Map<string,Row[]>();
    for (const task of this.tasks) {
      const goal = task.goal || "Tasks";
      if (!groups.has(goal)) groups.set(goal,[]);
      groups.get(goal)!.push({label:task.title,description:this.name(task.assignee)+" · "+task.state,icon:icons[task.state],
        detail:[task.title,task.model,task.note].filter(Boolean).join("\n"),run:()=>this.task(task)});
    }
    for (const [label,children] of groups) rows.push({label,icon:"tasklist",children,description:children.length+" tasks"});
    const local = this.broker();
    const waiting = local?.localWaiting ?? [];
    const activity:Row[] = [
      ...this.activity.locks.map(lock=>({label:lock.path,icon:"lock",description:(lock.ownerId===this.session.localPeerId && local?.holder(lock.path)) || this.name(lock.ownerId),
        detail:"Lease expires at "+new Date(lock.expiresAt).toLocaleTimeString()+" unless renewed"})),
      ...this.activity.waiting.map(waiter=>({label:waiter.path,icon:"watch",description:this.name(waiter.ownerId)+" waiting"})),
      ...waiting.map(ticket=>({label:ticket.path,icon:"watch",description:ticket.label+" waiting locally"}))
    ];
    rows.push({label:"File locks",icon:"shield",description:activity.length ? this.activity.locks.length+" held · "+(this.activity.waiting.length+waiting.length)+" waiting" : "None",children:activity},
      {label:"Run preview",icon:"browser",run:()=>this.preview.run(this.sync)},
      {label:"Save checkpoint",icon:"cloud-upload",run:()=>this.checkpoints.save(this.live())},
      {label:"Restore files",icon:"history",run:()=>this.checkpoints.rollback(this.live())});
    return rows;
  }

  private retry() {
    const group = this.sync.projectSync;
    ensure(group,"Wait for a group workspace.");
    group.retry();
    this.refresh();
  }

  private async repair(file:string) {
    const group = this.sync.projectSync;
    ensure(group,"Room is disconnected.");
    const {local,remote} = await group.compare(file);
    await this.reviews.compare(file,local.content,remote.content,"Local ↔ room");
    const answer = await vscode.window.showWarningMessage("Back up local changes and use the room version of "+file+"?","Back up and repair");
    if (answer) await group.repair(file,local,remote);
  }

  async create(text?:string) {
    const live = this.live();
    const input = text ?? await vscode.window.showInputBox({title:"New team task",prompt:"Describe one task. For several tasks, use Plan in Room chat."});
    if (!input?.trim()) return;
    const lines = input.trim().split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
    const goal = lines.length>1 ? lines.shift()! : "";
    ensure(lines.length<=100,"Use up to 100 tasks per board.");
    ensure(goal.length<=300 && lines.every(title=>title.length<=2000),"Keep the goal under 300 characters and each task under 2,000.");
    const members = (await this.session.roomRequest({action:"members"},live.signal)).members as Member[];
    const items = [];
    for (const title of lines) {
      const picked = await this.assigneeFor(title,members);
      if (!picked) return;
      items.push({title,assignee:picked.id});
    }
    await live.board({action:"task",op:"create",goal,items});
    return true;
  }

  private async assigneeFor(title:string,members:Member[]) {
    return vscode.window.showQuickPick([{label:"Unassigned",id:"",description:"Anyone can claim"},
      ...members.map(m=>({label:m.peerId===this.session.localPeerId ? "You" : m.name,id:m.peerId,description:m.online ? "Online" : "Offline"}))],
      {title:"Assign · "+title,placeHolder:"Their agent starts only when they choose Run"});
  }

  private async team() {
    const live = this.live();
    const choices = (await live.board()).tasks.filter(t=>t.state==="open" && (!t.assignee || t.assignee===live.me));
    ensure(choices.length,"Create tasks or ask a teammate to assign work to you.");
    const picked = await vscode.window.showQuickPick(choices.map(task=>({label:task.title,description:task.goal,task})),
      {title:"Run team tasks in separate drafts",canPickMany:true,placeHolder:"Choose tasks to run on this computer"});
    if (!picked?.length) return;
    const models = await chatModels();
    const runs:{task:ProjectTask;selection?:ModelChoice}[] = [];
    for (const {task} of picked) {
      const selection = await vscode.window.showQuickPick([{label:"Automatic",model:undefined as ModelChoice|undefined},
        ...models.map(model=>({label:model.label,model}))],{title:"Agent · "+task.title});
      if (!selection) return;
      runs.push({task,selection:selection.model});
    }
    const errors:string[] = [];
    const work = async()=>{
      for (let run=runs.shift();run;run=runs.shift()) {
        try { await live.run(run.task,this.chat,run.selection); }
        catch (error) { errors.push(run.task.title+" · "+message(error)); }
      }
    };
    await Promise.all(Array.from({length:Math.min(3,runs.length)},work));
    if (errors.length) throw new Error(errors.join("\n"));
  }

  private async task(task:ProjectTask) {
    const live = this.live();
    const mine = task.assignee===live.me, manages = task.creator===live.me || this.session.state.role==="host";
    const actions:{label:string;run:()=>Promise<unknown>}[] = [];
    if (task.state==="open") {
      if (mine || !task.assignee) actions.push({label:"Run in draft · "+(this.chat.selection?.label ?? "Automatic"),
        run:()=>live.run(task,this.chat,this.chat.selection)});
      if (!task.assignee) actions.push({label:"Claim task",run:()=>live.update(task,"assign",{assignee:live.me})});
      if (mine || manages) actions.push({label:"Assign task",run:async()=>{
        const selected = await this.assigneeFor(task.title,this.members);
        if (selected) await live.update(task,"assign",{assignee:selected.id});
      }});
    }
    if (task.state==="review") actions.push({label:"Review "+task.changes.length+" changes",run:async()=>{
      const edits = await live.edits(task);
      if (!mine && !manages) {
        const selected = await vscode.window.showQuickPick(edits.map(edit=>({label:edit.path,edit})),{title:task.title});
        if (selected) await this.reviews.compare(selected.label,(await live.read(selected.label)).content,selected.edit.content,"Room ↔ proposal");
        return;
      }
      if (!await this.reviews.approve(task.title,edits,live.read,live.signal)) return;
      const count = await live.apply(edits,task);
      void vscode.window.showInformationMessage("Task complete · "+count+" changes synced.");
    }});
    if (task.state!=="open" && (manages || mine)) actions.push({label:"Reopen for changes",run:async()=>{
      const note = await vscode.window.showInputBox({title:"Reopen and discard any pending draft",prompt:"Leave a handoff for the next agent",value:task.note});
      if (note!==undefined) await live.update(task,"reopen",{note});
    }});
    if (manages && ["open","done"].includes(task.state)) actions.push({label:"Archive task",run:async()=>{
      if (await vscode.window.showWarningMessage("Remove this task from the board?",{modal:true},"Archive")) await live.update(task,"archive");
    }});
    actions.push({label:"View details",run:async()=>vscode.window.showInformationMessage(task.title,
      {modal:true,detail:[task.goal,this.name(task.assignee),task.state,task.model,task.note].filter(Boolean).join("\n")})});
    const choice = await vscode.window.showQuickPick(actions,{title:task.title,placeHolder:this.name(task.assignee)+" · "+task.state});
    await choice?.run();
  }
}
