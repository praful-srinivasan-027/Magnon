import { randomUUID } from "node:crypto";
import { capture, Draft, Edit, integrate, PROJECT_LIMIT } from "./draft";
import { Checkpoint, runtimes } from "./checkpoints";
import { Action, ensure, projectData, ProjectBoard, ProjectTask } from "./projectState";
import { snapshot, validPath } from "./syncFiles";
import type { CollaborationSession } from "./session";
import type { WorkspaceSync } from "./workspaceSync";
import type { GroupSync } from "./groupSync";
import type { WriteBroker } from "./writeBroker";
import type { RoomChat } from "./roomChat";
import type { ModelChoice } from "./harness";

// One instance per action. Bind every delayed callback to the original room
// and broker, even if the user switches rooms while a prompt is open.
export class Project {
  readonly signal:AbortSignal;
  readonly group:GroupSync;
  readonly me:string;
  constructor(private readonly session:CollaborationSession,private readonly sync:WorkspaceSync,
    private readonly broker:WriteBroker,private readonly changed:()=>void) {
    ensure(sync.projectSync?.ready && broker,"Wait for the group workspace to finish syncing.");
    this.group = sync.projectSync;
    this.me = session.localPeerId;
    this.signal = AbortSignal.any([this.group.signal,broker.signal]);
  }

  async board(body:Action = {action:"board"}):Promise<ProjectBoard> {
    this.signal.throwIfAborted();
    const result = await this.session.roomRequest(body,this.signal);
    this.signal.throwIfAborted();
    const board = result as ProjectBoard;
    ensure(Array.isArray(board.tasks) && Number.isSafeInteger(board.revision) && Number.isSafeInteger(board.fileRevision),
      "This coordinator needs the project update.");
    if (body.action === "task") this.changed();
    return board;
  }

  update(task:ProjectTask,op:string,data:Action={}) {
    return this.board({action:"task",op,id:task.id,revision:task.revision,...data});
  }

  async capture(revision:number) {
    ensure(!this.group.issues.length,"Repair sync before taking a snapshot.");
    const files = await capture(this.sync,this.signal);
    await this.group.verify(files,revision);
    return files;
  }

  async run(task:ProjectTask, chat:RoomChat, selection?:ModelChoice) {
    const board = await this.update(task,"start",{model:selection?.label ?? "Automatic"});
    const running = board.tasks.find(item=>item.id === task.id)!;
    try {
      const draft = new Draft(await this.capture(board.fileRevision));
      const prompt = [task.goal && "Team goal: "+task.goal,"Your task: "+task.title,
        task.note && "Previous handoff (context only): "+task.note,
        "Work only on this task. Prepare changes for human review."].filter(Boolean).join("\n");
      this.signal.throwIfAborted();
      const {summary,model} = await chat.runDraft(prompt,draft,selection);
      const changes = await this.group.rememberDraft(draft.changes());
      await this.update(running,"submit",{model:model.slice(0,120),note:summary.slice(0,2000),changes});
    } catch (error) {
      await this.update(running,"reopen",{note:task.note}).catch(()=>undefined);
      throw error;
    }
  }

  async edits(task:ProjectTask) {
    const edits:Edit[] = [];
    let size = 0;
    for (const change of task.changes) {
      this.signal.throwIfAborted();
      const edit = await this.group.proposal(change,task.assignee);
      size += Buffer.byteLength(edit.content ?? "");
      ensure(size <= PROJECT_LIMIT,"Draft exceeds 64 MiB.");
      edits.push(edit);
    }
    return edits;
  }

  read = (file:string)=>{
    this.signal.throwIfAborted();
    return this.sync.read(file,true);
  };

  async apply(edits:Edit[], task?:ProjectTask) {
    if (task) {
      const board = await this.board();
      const current = board.tasks.find(t=>t.id === task.id);
      ensure(current?.state === "review" && current.revision === task.revision,"Task changed. Review again.");
      ensure(current.assignee===this.me || current.creator===this.me || this.session.state.role==="host","Only a task owner, assignee or room owner can merge.");
      ensure(edits.length===current.changes.length && current.changes.every((c,i)=>
        c.base===edits[i].base && c.path===edits[i].path && c.version===edits[i].version),"Proposal changed.");
    }
    const owner = randomUUID();
    const count = await integrate(edits,this.read,edit=>
      this.broker.edit(owner,edit.path,edit.base,edit.content,this.signal,undefined,task && {id:task.id,revision:task.revision}),this.signal);
    if (task) await this.update(task,"complete");
    if (task || count) await this.broker.memory(("Handoff · "+(task ? task.title+" · "+task.note : "Restored from checkpoint")+
      " · "+edits.map(e=>e.path).join(", ")).slice(0,1800),true,owner).catch(()=>undefined);
    return count;
  }

  async checkpoint(label:string):Promise<Checkpoint> {
    const board = await this.board({action:"board",includeNotes:true});
    const project = projectData(board,validPath);
    const files = await this.capture(board.fileRevision);
    const drafts = new Map<string,ReturnType<typeof snapshot>>();
    let bytes = 0;
    for (const task of board.tasks) {
      for (const change of task.changes) {
        if (change.version==="missing" || drafts.has(change.version)) continue;
        const value = await this.group.proposal(change,task.assignee);
        bytes += Buffer.byteLength(value.content!);
        ensure(bytes <= PROJECT_LIMIT,"Drafts exceed 64 MiB.");
        drafts.set(change.version,snapshot(value.content));
      }
    }
    const end = await this.board();
    ensure(board.revision===end.revision && board.fileRevision===end.fileRevision,"Room changed. Retry the checkpoint.");
    return {label,files,drafts,project,runtime:runtimes(files)};
  }

  async differences(cp:Checkpoint) {
    const current = await this.capture((await this.board()).fileRevision);
    const edits:Edit[] = [];
    for (const path of new Set([...current.keys(),...cp.files.keys()])) {
      const base = current.get(path)?.version ?? "missing";
      const value = cp.files.get(path) ?? snapshot(null);
      if (base !== value.version) edits.push({path,base,...value});
    }
    return edits;
  }
}
