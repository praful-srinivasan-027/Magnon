const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const Module = require("node:module");
const original = Module._load;
const workspace = {isTrusted:true, textDocuments:[], findFiles:async()=>[]};
Module._load = function(id,...rest) {return id==="vscode"?{workspace}:original.call(this,id,...rest)};
const {FileLockManager}=require("../dist/locks");
const {WorkspaceSync,snapshot}=require("../dist/workspaceSync");
const {WriteBroker}=require("../dist/writeBroker");
Module._load=original;
const base="https://agent-collab-signaling.agent-collab-vscode.workers.dev";
const sockets=[], sessions=[], signal=AbortSignal.timeout(60000);
let root, holdAck;
const responses=[];
async function main() {
  root=await fs.mkdtemp(path.join(os.tmpdir(),"collab-room-"));
  const room=await (await fetch(base+"/rooms",{method:"POST",signal})).json();
  assert.ok(room.roomId);
  for(const role of ["host","guest"]) {
    const token=room[role+"Token"], id=crypto.randomUUID();
    const uri=new URL(base.replace("https:","wss:")+"/ws/"+room.roomId);
    uri.search=new URLSearchParams({role,token,peer_id:id});
    const sock=new WebSocket(uri);
    sockets.push(sock);
    await new Promise((resolve,reject)=>{
      sock.on("error",reject);
      sock.on("message",data=>{if(JSON.parse(data).type==="session.joined")resolve()});
    });
    const folder=path.join(root,role);
    await fs.mkdir(folder);
    const locks=new FileLockManager(id);
    const api=async payload=>{
      const response=await fetch(base+"/rooms/"+room.roomId+"/locks?token="+encodeURIComponent(token),
        {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal});
      assert.ok(response.ok,"Coordinator status "+response.status);
      return response.json();
    };
    locks.setBackend(api);
    const session={localPeerId:id,state:{status:"connected",roomId:room.roomId,role},
      sendData(msg){
        const deliver=()=>session.other.sync.receive(msg,id).catch(e=>responses.push(e.message));
        if (msg.type==="file.ack" && holdAck) holdAck.push(deliver);
        else setImmediate(deliver);
      },locks,folder};
    session.sync=new WorkspaceSync(session,locks,()=>{});
    session.broker=new WriteBroker(locks,session.sync,"");
    sessions.push(session);
  }
  const [a,b]=sessions;
  for(const peer of sessions){
    peer.other=peer===a?b:a;
    peer.state.remotePeerId=peer.other.localPeerId;
    workspace.workspaceFolders=[{uri:{scheme:"file",fsPath:peer.folder}}];
    await peer.broker.start([]);
  }
  // Record initial messages until both endpoints have opened.
  const hellos=[];
  for(const peer of sessions) {
    workspace.workspaceFolders=[{uri:{scheme:"file",fsPath:peer.folder}}];
    const send=peer.sendData;
    peer.sendData=msg=>hellos.push(()=>peer.other.sync.receive(msg,peer.localPeerId));
    await peer.sync.start();
    peer.sendData=send;
  }
  await Promise.all(hellos.map(f=>f()));
  assert.ok(a.sync.ready && b.sync.ready);
  const file="src/hello.ts";
  const edit=(peer,owner,content,expected="missing",target=file)=>peer.broker.edit(owner,target,expected,content,signal);
  holdAck=[];
  const first=edit(a,"codex-1","hello");
  while(!holdAck.length) {signal.throwIfAborted();await new Promise(r=>setTimeout(r,50));}
  const check=await b.locks.list();
  assert.equal(check[0].ownerId,a.localPeerId);
  const stale=assert.rejects(edit(b,"agy-1","bad"),/Stale/);
  const sameMachine=assert.rejects(edit(a,"codex-2","other"),/Stale/);
  const queued=holdAck;
  holdAck=undefined;
  await queued[0]();await Promise.all([first,stale,sameMachine]);
  assert.equal((await b.sync.read(file)).content,"hello");
  console.log("Host create, ACK barrier, queue and stale edit rejection passed.");
  await Promise.all([edit(b,"agy-2","guest update",snapshot("hello").version),edit(a,"codex-3","parallel","missing","src/other.ts")]);
  assert.equal((await a.sync.read(file)).content,"guest update");
  assert.equal((await b.sync.read("src/other.ts")).content,"parallel");
  const lease=JSON.parse(await a.broker.call("codex","acquire_file_lock",{path:file},signal)).lease;
  await assert.rejects(a.broker.call("claude","write_locked_file",{path:file,lease,content:"bad"},signal),/lease/);
  await assert.rejects(a.broker.call("codex","write_locked_file",{path:file,lease,content:"bad"},signal),/Read/);
  await a.broker.call("codex","read_locked_file",{path:file,lease},signal);
  await a.broker.call("codex","write_locked_file",{path:file,lease,content:"staged"},signal);
  assert.equal((await a.sync.read(file)).content,"guest update");
  await a.broker.call("codex","release_file_lock",{path:file,lease},signal);
  assert.equal((await b.sync.read(file)).content,"staged");
  await assert.rejects(a.broker.call("codex","read_locked_file",{path:file,lease},signal),/lease/);
  console.log("Guest update, parallel files, wrong identity, staged write, release and expired access passed.");
  await edit(b,"delete",null,snapshot("staged").version);
  assert.equal((await a.sync.read(file)).content,null);
  await fs.writeFile(path.join(a.folder,file),"outside edit");
  await assert.rejects(a.sync.read(file),/outside the broker/);
  assert.equal((await b.sync.read(file)).content,null);
  await fs.symlink(b.folder,path.join(a.folder,"link"));
  await assert.rejects(a.sync.read("link/src/other.ts"),/Linked/);
  await assert.rejects(a.sync.read("../escape.ts"));
  assert.deepEqual(responses,[]);
  console.log("Delete, direct edit blocking and path rejection passed.");
}
const timeout=setTimeout(()=>process.exit(2),70000);
main().catch(e=>{console.error(e.message,e.stack?.split("\n")[1]);process.exitCode=1}).finally(async()=>{
  for (const s of sessions) {s.broker.dispose();s.sync.stop();s.locks.dispose()}
  for (const s of sockets) s.terminate();
  if(root) await fs.rm(root,{recursive:true,force:true});
  clearTimeout(timeout);
});
