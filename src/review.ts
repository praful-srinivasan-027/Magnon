import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { Edit } from "./draft";
import { ensure } from "./projectState";
import { Snapshot } from "./syncFiles";

// Never place file contents, credentials, or absolute paths in a diff URI.
export class Reviews implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly content = new Map<string,string>();
  private readonly registration = vscode.workspace.registerTextDocumentContentProvider("agent-review",this);
  private readonly closed = vscode.workspace.onDidCloseTextDocument(doc=>this.content.delete(doc.uri.toString()));

  provideTextDocumentContent(uri:vscode.Uri) { return this.content.get(uri.toString()) ?? ""; }

  dispose() {
    this.registration.dispose();
    this.closed.dispose();
    this.content.clear();
  }

  async compare(file:string,before:string|null,after:string|null,title:string) {
    const uri = (text:string|null)=>{
      const value = vscode.Uri.from({scheme:"agent-review",path:"/"+randomUUID()+"/"+file});
      this.content.set(value.toString(),text ?? "");
      return value;
    };
    await vscode.commands.executeCommand("vscode.diff",uri(before),uri(after),title+" · "+file,{preview:true});
  }

  async approve(title:string, edits:Edit[], read:(file:string)=>Promise<Snapshot>, signal:AbortSignal) {
    if (!edits.length) return await vscode.window.showInformationMessage(title,{modal:true},"Mark complete") === "Mark complete";
    const reviewed = new Set<string>();
    while (true) {
      signal.throwIfAborted();
      const items = edits.map(edit=>({
        label:(reviewed.has(edit.path) ? "$(check) " : "$(diff) ")+edit.path,
        description:edit.content===null ? "Delete" : edit.base==="missing" ? "Create" : "Update",
        edit:edit as Edit|undefined
      }));
      items.push({label:"$(check-all) Apply and sync all",description:edits.length+" changes",edit:undefined});
      const choice = await vscode.window.showQuickPick(items,{title,placeHolder:"Select a file to compare, or apply all reviewed changes"});
      if (!choice) return false;
      if (!choice.edit) {
        const detail = edits.map(e=>(e.content===null ? "Delete " : e.base==="missing" ? "Create " : "Update ")+e.path).join("\n");
        return await vscode.window.showWarningMessage("Publish "+edits.length+" file changes to the room?",{modal:true,detail},"Apply and sync")==="Apply and sync";
      }
      const edit = choice.edit;
      const current = await read(edit.path);
      await this.compare(edit.path,current.content,edit.content,"Room ↔ proposal");
      reviewed.add(edit.path);
      const again = await vscode.window.showInformationMessage("Reviewing "+edit.path,"Back to changes");
      if (!again) return false;
      ensure(!signal.aborted,"Room closed.");
    }
  }
}
