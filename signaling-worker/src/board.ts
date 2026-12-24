import { ensure, projectData, ProjectTask, restoreTasks, updateTasks } from "../../src/projectState";
import type { Member } from "./group";

export class Board {
  constructor(private readonly sql:SqlStorage, private readonly valid:(file:unknown)=>boolean) {
    sql.exec("CREATE TABLE IF NOT EXISTS project_board (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER, tasks TEXT)");
  }

  private current() {
    const row = this.sql.exec<{revision:number;tasks:string}>("SELECT revision,tasks FROM project_board WHERE id=1").toArray()[0];
    return {revision:row?.revision ?? 0,tasks:JSON.parse(row?.tasks ?? "[]") as ProjectTask[]};
  }

  private save(tasks:ProjectTask[], revision:number) {
    this.sql.exec("INSERT OR REPLACE INTO project_board VALUES (1,?,?)",revision,JSON.stringify(tasks));
  }

  seed(input:unknown, host:string) {
    const data = projectData(input,this.valid);
    this.save(restoreTasks(data,host),1);
    for (const note of data.notes) {
      this.sql.exec("INSERT INTO room_memory(note,agent_id,created_at) VALUES (?,?,?)",note,"checkpoint",Date.now());
    }
  }

  release(peer:string) {
    const board = this.current();
    let changed = false;
    for (const task of board.tasks) {
      if (task.assignee !== peer) continue;
      task.assignee = "";
      if (task.state === "running") task.state = "open";
      task.revision++;
      changed = true;
    }
    if (changed) this.save(board.tasks,board.revision+1);
  }

  authorizes(review:Record<string,unknown>, member:Member, path:string, base:unknown, version:string) {
    const task = this.current().tasks.find(item=>item.id===review.id);
    return task && task.state==="review" && task.revision===review.revision &&
      (member.role==="host" || member.peerId===task.creator || member.peerId===task.assignee) &&
      task.changes.some(edit=>edit.path===path && edit.base===base && edit.version===version);
  }

  request(body:Record<string,unknown>, member:Member, fileRevision:number) {
    const board = this.current();
    if (body.action === "proposal") {
      const ok = board.tasks.some(task=>task.changes.some(change=>change.path === body.path && change.version === body.version));
      return Response.json({ok});
    }
    if (body.action === "task") {
      if (body.op === "complete") {
        const task = board.tasks.find(item=>item.id === body.id);
        for (const change of task?.changes ?? []) {
          const head = this.sql.exec<{version:string}>("SELECT version FROM group_files WHERE key=? AND path=?",
            change.path.normalize("NFC").toLowerCase(),change.path).toArray()[0];
          ensure((head?.version ?? "missing") === change.version,"proposal_not_applied");
        }
      }
      board.tasks = updateTasks(board.tasks,body,member.peerId,member.role === "host",
        peer=>!!this.sql.exec("SELECT 1 FROM group_members WHERE peer=?",peer).toArray().length,this.valid);
      this.save(board.tasks,++board.revision);
    }
    const notes = body.includeNotes === true ? this.sql.exec<{note:string}>(
      "SELECT note FROM room_memory ORDER BY id DESC LIMIT 100").toArray().map(row=>row.note).reverse() : [];
    return Response.json({...board,fileRevision,notes});
  }
}
