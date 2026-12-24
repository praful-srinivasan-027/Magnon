const vscode=require("vscode");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const path=require("node:path");
exports.run=async()=>{
  const folder=vscode.workspace.workspaceFolders[0].uri.fsPath;
  const config=vscode.workspace.getConfiguration("agentCollab");
  const name=path.basename(folder);
  assert.ok(["Alice","Bob"].includes(name));
  assert.equal(config.get("peerName"),name);
  assert.equal(config.get("signalingUrl"),"ws://127.0.0.1:8876");
  const extension=vscode.extensions.getExtension("local.agent-collab-vscode");
  await extension.activate();
  await vscode.commands.executeCommand("agentCollab.chat.focus");
  await vscode.commands.executeCommand("agentCollab.project.focus");
  const {CollaborationSession}=require("../dist/session");
  const session=new CollaborationSession(name,()=>{});
  try {
    await session.host(config.get("signalingUrl"),[]);
    for(let i=0;i<100 && session.state.status!=="connected";i++)await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(session.state.status,"connected");
    await fs.writeFile(path.join(path.dirname(folder),name+"-profile","test-passed"),"ok",{flag:"wx"});
  } finally {await session.disconnect()}
};
