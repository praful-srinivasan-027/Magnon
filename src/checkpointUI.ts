import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as git from "./checkpoints";
import { ensure } from "./projectState";
import type { Project } from "./project";
import type { Reviews } from "./review";

type Pin = git.Destination & {id:string};
const key = "project.checkpoint";

function folder() {
  const folders = vscode.workspace.workspaceFolders;
  ensure(vscode.workspace.isTrusted && folders?.length===1 && folders[0].uri.scheme==="file","Open one trusted local folder.");
  return folders[0].uri.fsPath;
}

export class CheckpointUI {
  constructor(private readonly state:vscode.Memento,private readonly reviews:Reviews,
    private readonly host:(cp:git.Checkpoint)=>Promise<void>) {}

  private async choose(create:boolean,signal:AbortSignal) {
    const pin = this.state.get<Pin>(key);
    const remote = (await vscode.window.showInputBox({title:"Project repository",
      prompt:"Use a private Git remote you trust. Anyone with repository access can read the checkpoint.",
      value:pin?.remote ?? await git.origin(folder(),signal),ignoreFocusOut:true,
      placeHolder:"https://github.com/team/project.git"}))?.trim();
    if (!remote) return;
    const choices = await git.projects(remote,signal);
    if (!create) ensure(choices.length,"No project checkpoint branches found in this repository.");
    const items = choices.map(c=>({label:c.name,description:c.id.slice(0,8),project:c.name,id:c.id}));
    if (create) items.push({label:"$(add) New project",description:"Create a checkpoint branch",project:"",id:""});
    const item = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items,
      {title:"Choose a project",placeHolder:pin?.project ?? "Project name"});
    if (!item) return;
    const project = item.project || (await vscode.window.showInputBox({title:"Name this project",
      value:vscode.workspace.name?.toLowerCase().replace(/[^a-z0-9]+/g,"-").slice(0,63),
      validateInput:s=>/^[a-z0-9][a-z0-9_-]{0,62}$/.test(s) ? undefined : "Use a lowercase name starting with a letter or number."}));
    if (project) return {remote,project,id:item.id};
  }

  private async pick(signal:AbortSignal) {
    const dest = await this.choose(false,signal);
    if (!dest) return;
    const history = await git.history(dest,signal);
    const picked = await vscode.window.showQuickPick(history.map(entry=>({
      label:entry.label,description:new Date(entry.date).toLocaleString(),detail:entry.id.slice(0,12),id:entry.id
    })),{title:"Choose a saved checkpoint"});
    if (!picked) return;
    const cp = await git.load(dest,picked.id,signal);
    return {dest:{...dest,id:picked.id},cp};
  }

  async resume() {
    const root = folder();
    ensure((await fs.readdir(root)).every(name=>name===".git"),"Open an empty trusted folder to resume. Use Restore files inside an existing room.");
    const chosen = await this.pick(new AbortController().signal);
    if (!chosen) return;
    const {cp,dest} = chosen;
    const detail = [root,cp.label,cp.files.size+" files · "+cp.project.tasks.length+" tasks · "+cp.project.notes.length+" memory notes",
      ...cp.runtime.map(r=>r.file+" · "+r.install+" · npm run "+r.scripts[0]),
      "A fresh invitation will be created. Tasks can be reassigned. No commands will run automatically."].join("\n");
    const answer = await vscode.window.showWarningMessage("Resume this project in a new room?",{modal:true,detail},"Resume project");
    if (!answer) return;
    ensure(folder()===root,"The workspace changed.");
    await this.host(cp);
    await this.state.update(key,dest);
  }

  async save(project:Project) {
    const dest = await this.choose(true,project.signal);
    if (!dest) return;
    const label = (await vscode.window.showInputBox({title:"Name this checkpoint",placeHolder:"Login flow ready for testing",
      validateInput:value=>value.trim() && value.length<=160 ? undefined : "Enter a name up to 160 characters."}))?.trim();
    if (!label) return;
    const cp = await project.checkpoint(label);
    const pin = this.state.get<Pin>(key);
    const changed = dest.id && (pin?.id!==dest.id || pin.remote!==dest.remote || pin.project!==dest.project);
    const detail = [dest.remote,"agent-collab/"+dest.project,
      changed ? "The latest saved version differs from your last checkpoint. Saving makes this room the new latest version. Earlier snapshots remain in Git." : "",
      cp.files.size+" shared files · "+cp.project.tasks.length+" tasks · "+cp.drafts.size+" draft blobs · "+cp.project.notes.length+" memory notes",
      "These include shared files even if Git ignores them. Verify that the repository is private and these files and notes contain no secrets. Chat history and credentials are excluded."].filter(Boolean).join("\n\n");
    const answer = await vscode.window.showWarningMessage("Publish this checkpoint to Git?",{modal:true,detail},"Save checkpoint");
    if (answer !== "Save checkpoint") return;
    const id = await git.save(dest,dest.id || undefined,cp,project.signal);
    await this.state.update(key,{...dest,id});
    void vscode.window.showInformationMessage("Saved "+label+" · "+id.slice(0,8)+". Newer changes need another checkpoint.");
  }

  async rollback(project:Project) {
    const chosen = await this.pick(project.signal);
    if (!chosen) return;
    const edits = await project.differences(chosen.cp);
    if (!edits.length) { void vscode.window.showInformationMessage("The shared files already match this checkpoint."); return; }
    const items = await vscode.window.showQuickPick(edits.map(edit=>({label:edit.path,
      description:edit.content === null ? "Delete from room" : edit.base==="missing" ? "Recreate" : "Restore",edit})),
      {title:"Restore selected files · "+chosen.cp.label,canPickMany:true,placeHolder:"Only selected paths will change"});
    if (!items?.length) return;
    const selected = items.map(item=>item.edit);
    if (!await this.reviews.approve("Restore files · "+chosen.cp.label,selected,project.read,project.signal)) return;
    const count = await project.apply(selected);
    void vscode.window.showInformationMessage("Restored "+count+" files to the room.");
  }
}
