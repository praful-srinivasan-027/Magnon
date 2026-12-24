import { randomUUID } from "node:crypto";
import * as vscode from "vscode";

type Role = "host" | "guest";

export async function approveSharing(folder: string, files: string[], local: Map<string,string>, remote: Map<string,string>,
  signal: AbortSignal): Promise<void> {
  const items = files.map(file => ({
    label:file, description:!local.has(file) ? "Receive" : !remote.has(file) ? "Send" : "Compare"
  }));
  const count = (action: string) => items.filter(item => item.description === action).length;
  const detail = [
    folder,
    "Send " + count("Send") + " • Receive " + count("Receive") + " • Compare " + count("Compare"),
    "Both people must approve before sharing contents. You’ll review conflicts before any copies are made. Check for private files first.",
    ...items.slice(0, 6).map(item => item.description + "   " + item.label),
    ...(items.length > 6 ? ["… and " + (items.length - 6) + " more"] : [])
  ].join("\n");
  while (true) {
    signal.throwIfAborted();
    const choice = await vscode.window.showWarningMessage("Share files between these two folders?",
      { modal:true, detail }, "Share files", "See all files");
    if (choice === "Share files") return;
    if (choice !== "See all files") throw new Error("Folder review cancelled.");
    signal.throwIfAborted();
    await vscode.window.showQuickPick(items, {title:"Files to share", matchOnDescription:true,
      placeHolder:"Search by name or action. Press Escape to return to the review."});
  }
}

export async function approveSkipping(folder:string, files:string[], signal:AbortSignal):Promise<void> {
  signal.throwIfAborted();
  const choice = await vscode.window.showWarningMessage(
    "Some files cannot be shared between these folders.",
    {modal:true,detail:[
      folder,
      "A file may exceed the 4 MiB limit, be linked, or be unreadable.",
      "Skip these files on both computers to sync the rest. Local copies stay unchanged.",
      ...files.slice(0,12),
      ...(files.length > 12 ? ["… and " + (files.length-12) + " more"] : [])
    ].join("\n")},
    "Skip files and continue"
  );
  if (choice !== "Skip files and continue") throw new Error("Folder review cancelled. Fix the listed files and reconnect.");
  signal.throwIfAborted();
}

export async function resolveConflict(file: string, local: string, remote: string, signal: AbortSignal,
  proposal?: Role): Promise<Role> {
  const mine = proposal ? "guest" : "host";
  const host = mine === "host" ? local : remote;
  const guest = mine === "guest" ? local : remote;
  const scheme = "agent-compare-" + randomUUID();
  let provider: vscode.Disposable | undefined;
  try {
    while (true) {
      signal.throwIfAborted();
      const compare = {label:"$(diff) Compare versions", description:"Host on the left, guest on the right"};
      const choices = proposal ? [
        {label:proposal === "host" ? "Accept host’s copy and back up mine" : "Keep my copy on both computers", winner:proposal}
      ] : [
        {label:"Keep my copy on both computers", winner:"host" as const},
        {label:"Use guest’s copy and back up mine", winner:"guest" as const}
      ];
      const choice = await vscode.window.showQuickPick([compare, ...choices, {label:"Cancel folder review"}], {
        title:(proposal ? "Host proposes keeping the " + proposal + " copy of " : "Choose which copy to keep for ") + file,
        placeHolder:"Both people must agree. The replaced file will be backed up locally.", ignoreFocusOut:true
      });
      if (choice && "winner" in choice) return choice.winner;
      if (choice !== compare) throw new Error("Folder review cancelled.");
      signal.throwIfAborted();
      provider ??= vscode.workspace.registerTextDocumentContentProvider(scheme, {
        provideTextDocumentContent: uri => uri.authority === "host" ? host : guest
      });
      const uri = (authority: Role) => vscode.Uri.from({scheme, authority, path:"/" + file});
      await vscode.commands.executeCommand("vscode.diff", uri("host"), uri("guest"), file + " — Host ↔ Guest", {preview:true});
      // Let the user scroll the diff before reopening the picker.
      if (!await vscode.window.showInformationMessage("Comparing " + file + " • Host left, guest right", "Continue review")) {
        throw new Error("Folder review cancelled.");
      }
    }
  } finally { provider?.dispose(); }
}
