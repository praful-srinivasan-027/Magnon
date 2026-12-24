// Run via VS Code --extensionTestsPath in a disposable local workspace.
const vscode = require("vscode");
const assert = require("node:assert/strict");
const {setTimeout:delay}=require("node:timers/promises");
exports.run = async()=>{
  const extension=vscode.extensions.getExtension("local.agent-collab-vscode");
  assert.ok(extension);
  await extension.activate();
  const commands=await vscode.commands.getCommands(true);
  for (const name of ["newTask","runTeam","saveCheckpoint","restoreFiles","resumeProject","preview","refreshProject","retrySync"]) {
    assert.ok(commands.includes("agentCollab."+name),name);
  }
  await vscode.commands.executeCommand("agentCollab.chat.focus");
  await vscode.commands.executeCommand("agentCollab.project.focus");
  await vscode.commands.executeCommand("agentCollab.refreshProject");
  assert.ok(vscode.workspace.isTrusted);
  await vscode.workspace.getConfiguration("agentCollab").update("signalingUrl","ws://127.0.0.1:8876",vscode.ConfigurationTarget.Workspace);
  const {CollaborationSession}=require("../dist/session");
  const {WorkspaceSync}=require("../dist/workspaceSync");
  const {FileLockManager}=require("../dist/locks");
  const {snapshot}=require("../dist/syncFiles");
  const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os");
  const root=vscode.workspace.workspaceFolders[0].uri.fsPath;
  assert.ok(path.basename(root)==="test-project" && !(await fs.readdir(root)).some(n=>n!==".vscode"));
  const storage=await fs.mkdtemp(path.join(os.tmpdir(),"collab-host-test-"));
  let sync,error;
  const session=new CollaborationSession("Test",state=>{
    if(state.status==="connected") void sync.start().catch(e=>{error=e});
    if(state.status==="error") error=Error(state.detail);
  });
  const locks=new FileLockManager(session.localPeerId);
  const reports=[];
  sync=new WorkspaceSync(session,locks,msg=>reports.push(msg),storage);
  try {
    await session.host("ws://127.0.0.1:8876",[],{label:"Host test",files:new Map([["src/demo.ts",snapshot("export const restored = true;")]]),
      drafts:new Map(),runtime:[],project:{tasks:[],notes:["Handoff for recovery"]}});
    for(let i=0;i<200 && !sync.ready && !error;i++)await delay(100);
    if (error) throw error;
    assert.equal(sync.ready,true,reports.join(" "));
    assert.match(await fs.readFile(path.join(root,"src/demo.ts"),"utf8"),/restored/);
    const state=await session.roomRequest({action:"board",includeNotes:true});
    assert.deepEqual(state.notes,["Handoff for recovery"]);
    await fs.writeFile(path.join(root,"recovery-passed"),"ok");
    console.log("PASS: real VS Code activation, chat and Project views, local coordinator connection, restored workspace and memory.");
  } finally {
    sync.dispose();locks.dispose();await session.disconnect();
    await fs.rm(storage,{recursive:true,force:true});
  }
};
