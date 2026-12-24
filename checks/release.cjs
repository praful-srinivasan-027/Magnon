const assert = require("node:assert/strict");
const fs = require("node:fs");
const {randomUUID,randomBytes} = require("node:crypto");
const {compactInvite,expandInviteCode,DEFAULT_SIGNAL_SERVER} = require("../dist/inviteCode");
const {parseServerUrl,roomStorageId} = require("../dist/coordinator");
const {snapshot,validPath} = require("../dist/syncFiles");
const {updateTasks} = require("../dist/projectState");
const {extractPdf} = require("../dist/attachments");
const {codexRoomArgs} = require("../dist/nativeCodex");
const pkg = require("../package.json");
const lock = require("../package-lock.json");

async function main() {
  assert.equal(pkg.version,lock.version);
  assert.equal(pkg.version,lock.packages[""].version);
  assert.equal(pkg.license,"MIT");
  const broker="http://127.0.0.1:12345/mcp/"+randomBytes(32).toString("hex")+"?room_id=";
  const args=codexRoomArgs(broker);
  const tools=["acquire_file_lock","read_locked_file","write_locked_file","release_file_lock","create_files"];
  assert.ok(args.includes("mcp_servers.agent_collab.enabled_tools="+JSON.stringify(tools)));
  assert.deepEqual(args.filter(arg=>arg.includes("approval_mode")),tools.map(tool=>
    `mcp_servers.agent_collab.tools.${tool}.approval_mode="approve"`));
  assert.throws(()=>codexRoomArgs(broker.replace("127.0.0.1","remote.example")));
  assert.throws(()=>codexRoomArgs(broker+"external"));
  assert.equal(pkg.contributes.configuration.properties["agentCollab.signalingUrl"].default,DEFAULT_SIGNAL_SERVER);
  assert.ok(fs.existsSync(pkg.main));
  const id=randomUUID(),secret=randomBytes(32).toString("base64url");
  const url=new URL(expandInviteCode(compactInvite(DEFAULT_SIGNAL_SERVER,id,secret,"",true)));
  assert.equal(url.searchParams.get("roomId"),id);
  assert.equal(url.searchParams.get("token"),secret);
  assert.equal(url.searchParams.get("mode"),"group");
  assert.equal(roomStorageId(DEFAULT_SIGNAL_SERVER,id),id);
  assert.notEqual(roomStorageId("wss://other.example",id),id);
  for(const value of ["ws://other.example","wss://user:pass@example.org","https://example.org","wss://example.org?a=b","wss://example.org/path"]) {
    assert.throws(()=>parseServerUrl(value));
  }
  assert.equal(parseServerUrl("ws://127.0.0.1:8876/"),"ws://127.0.0.1:8876");
  for(const file of ["../a.js",".env",".git/config",".wrangler/id.json","node_modules/test/a.ts","con.txt"]) assert.equal(validPath(file),false);
  const [t]=updateTasks([],{op:"create",items:[{title:"Demo"}]},id,true,()=>true,validPath);
  const [running]=updateTasks([t],{op:"start",id:t.id,revision:t.revision,model:"fake"},id,false,()=>true,validPath);
  const submit={op:"submit",id:t.id,revision:running.revision,note:"Review",model:"test",
    changes:[{path:"test.ts",base:"missing",version:snapshot("test").version}]};
  assert.throws(()=>updateTasks([running],submit,randomUUID(),false,()=>true,validPath),/cannot_submit/);
  assert.throws(()=>updateTasks([running],{...submit,changes:[...submit.changes,...submit.changes]},id,true,()=>true,validPath),/duplicate/);
  assert.throws(()=>updateTasks([running],{...submit,revision:t.revision},id,true,()=>true,validPath),/task_changed/);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(extractPdf(require("./pdfFixture.cjs")(),controller.signal),{name:"AbortError"});
  console.log("PASS: release metadata, coordinator scoping, invite integrity, unsafe paths, task authorization and attachment cancellation.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
