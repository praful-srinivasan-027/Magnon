// Pure data shared by the extension and the room coordinator. Credentials and
// machine-specific paths never belong to a project.
export type Proposal = {path:string; base:string; version:string};
export type ProjectTask = {
  id:string; revision:number; goal:string; title:string; creator:string; assignee:string;
  state:"open"|"running"|"review"|"done"; model:string; note:string; changes:Proposal[];
};
export type SavedTask = Pick<ProjectTask,"goal"|"title"|"state"|"model"|"note"|"changes">;
export type ProjectData = {tasks:SavedTask[]; notes:string[]};
export type ProjectBoard = {tasks:ProjectTask[]; revision:number; fileRevision:number; notes:string[]};
export type ReviewRef = Pick<ProjectTask,"id"|"revision">;
export type Action = Record<string,unknown>;

export function ensure(condition:unknown, reason:string):asserts condition {
  if (!condition) throw new Error(reason);
}
function text(value:unknown, length:number):string {
  ensure(typeof value === "string" && value.length <= length && !value.includes("\0"),"invalid_project_text");
  return value.trim();
}
function required(value:unknown, length:number):string {
  const result = text(value,length);
  ensure(result,"empty_project_text");
  return result;
}

export function proposals(input:unknown, allowed:(file:unknown)=>boolean):Proposal[] {
  ensure(Array.isArray(input) && input.length <= 256,"invalid_proposal");
  const seen = new Set<string>();
  return input.map(entry => {
    ensure(entry && typeof entry.path === "string" && allowed(entry.path),"invalid_proposal_path");
    const key = entry.path.normalize("NFC").toLowerCase();
    ensure(!seen.has(key),"duplicate_proposal");
    seen.add(key);
    const {path,base,version} = entry;
    for (const value of [base,version]) {
      ensure(typeof value === "string" && /^(missing|[0-9a-f]{64})$/.test(value),"invalid_proposal_hash");
    }
    ensure(base !== version,"unchanged_proposal");
    return {path,base,version};
  });
}

export function projectData(input:unknown, allowed:(file:unknown)=>boolean):ProjectData {
  const data = input as ProjectData;
  ensure(data && Array.isArray(data.tasks) && data.tasks.length <= 100 &&
    Array.isArray(data.notes) && data.notes.length <= 100,"invalid_project_data");
  const tasks = data.tasks.map((item):SavedTask=>{
    ensure(item && ["open","running","review","done"].includes(item.state),"invalid_task_state");
    const changes = proposals(item.changes,allowed);
    ensure(!changes.length || item.state === "review","invalid_task_changes");
    return {title:required(item.title,2000),goal:text(item.goal,300),model:text(item.model,120),
      note:text(item.note,2000),changes,state:item.state};
  });
  ensure(JSON.stringify(tasks).length <= 400000,"project_board_full");
  return {tasks,notes:data.notes.map(note=>required(note,2000))};
}

export function restoreTasks(data:ProjectData, host:string):ProjectTask[] {
  return data.tasks.map(task=>({...task,id:crypto.randomUUID(),revision:1,creator:host,assignee:"",
    state:task.state === "running" ? "open" : task.state}));
}

export function updateTasks(tasks:ProjectTask[], body:Action, actor:string, host:boolean,
  enrolled:(id:string)=>boolean, allowed:(file:unknown)=>boolean):ProjectTask[] {
  const next = tasks.slice();
  function member(id:unknown) {
    const value = text(id,36);
    ensure(!value || enrolled(value),"unknown_assignee");
    return value;
  }
  if (body.op === "create") {
    const goal = text(body.goal ?? "",300);
    ensure(Array.isArray(body.items) && body.items.length && next.length + body.items.length <= 100,"task_limit");
    for (const item of body.items) {
      next.push({id:crypto.randomUUID(),revision:1,title:required(item?.title,2000),goal,
        creator:actor,assignee:member(item.assignee ?? ""),state:"open",note:"",model:"",changes:[]});
    }
  } else {
    const index = next.findIndex(task=>task.id === body.id);
    const task = next[index];
    ensure(task && task.revision === body.revision,"task_changed");
    const owns = task.assignee === actor;
    const manages = task.creator === actor || host;
    const updated = {...task,revision:task.revision+1};
    next[index] = updated;
    switch (body.op) {
      case "assign":
        ensure(task.state === "open" && (manages || owns || (!task.assignee && body.assignee === actor)),"cannot_assign");
        updated.assignee = member(body.assignee);
        break;
      case "start":
        ensure(task.state === "open" && (!task.assignee || owns),"task_unavailable");
        updated.state = "running";
        updated.assignee = actor;
        updated.model = required(body.model,120);
        break;
      case "submit":
        ensure(task.state === "running" && owns,"cannot_submit");
        updated.state = "review";
        updated.model = required(body.model,120);
        updated.note = text(body.note,2000);
        updated.changes = proposals(body.changes,allowed);
        break;
      case "reopen":
        ensure(manages || owns,"cannot_reopen");
        updated.state = "open";
        updated.note = text(body.note,2000);
        updated.changes = [];
        break;
      case "complete":
        ensure(task.state === "review" && (manages || owns),"cannot_complete");
        updated.state = "done";
        updated.changes = [];
        break;
      case "archive":
        ensure(manages && (task.state === "open" || task.state === "done"),"cannot_archive");
        next.splice(index,1);
        break;
      default: throw new Error("unknown_task_action");
    }
  }
  ensure(JSON.stringify(next).length <= 400000,"project_board_full");
  return next;
}
