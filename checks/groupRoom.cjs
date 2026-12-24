// Run against a local Wrangler coordinator with Chrome installed.
const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { WebSocket, WebSocketServer } = require("ws");
const { groupTransport } = require("../dist/groupTransport");

const context = new AsyncLocalStorage();
const mock = {extensions:undefined,ProgressLocation:undefined,LanguageModelChatMessage:undefined,lm:undefined,workspace:{
  isTrusted:true,textDocuments:[],
  get workspaceFolders(){return [{uri:{scheme:"file",fsPath:context.getStore().folder}}]},
  async findFiles(){const folder=context.getStore().folder; return (await fs.readdir(folder)).map(name=>({fsPath:path.join(folder,name)}))}
},window:{showWarningMessage:async (_prompt,_opts,action)=>action}};
const original = Module._load;
Module._load = function(id,...args){return id === "vscode" ? mock : original.call(this,id,...args)};
const { FileLockManager } = require("../dist/locks");
const { WorkspaceSync } = require("../dist/workspaceSync");
const { WriteBroker } = require("../dist/writeBroker");
const {Project} = require("../dist/project");
const git = require("../dist/checkpoints");
const {runManaged} = require("../dist/harness");
const {RoomChat} = require("../dist/roomChat");
const { snapshot } = require("../dist/syncFiles");
Module._load = original;

const base = process.env.GROUP_TEST_URL ?? "http://127.0.0.1:8876";
const wsBase = base.replace(/^http/,"ws");
const fullRoom = process.env.GROUP_TEST_ALL_BROWSER === "1";
const benchmark = process.env.GROUP_TEST_PERF === "1";
let latency = 0;
const deadline = AbortSignal.timeout(fullRoom ? 140000 : 90000);
const endpoints = new Map(), raw = [];
let root, server, browser, wss, failure;
const shimKey = randomUUID();
const testIP = "127." + [...Buffer.from(shimKey.replaceAll("-","").slice(0,6),"hex")].join(".");
async function request(uri,body,status=200) {
  if (latency) await delay(latency);
  const response = await fetch(base+uri,{method:"POST",headers:{"content-type":"application/json",...(base.startsWith("http://127.0.0.1:") ? {"CF-Connecting-IP":testIP} : {})},body:JSON.stringify(body),signal:deadline});
  const data = await response.json();
  assert.equal(response.status,status,JSON.stringify(data));
  return data;
}
async function wait(check, description, ms=25000) {
  const end = Date.now()+ms;
  while (!(await check())) {
    if (failure) throw failure;
    deadline.throwIfAborted();
    if (Date.now()>end) throw new Error("Timed out waiting for "+description+" "+JSON.stringify([...endpoints.values()].map(p=>({name:p.config.peerName,state:p.state.status,peers:p.state.peers.length,ready:p.sync.ready,reports:p.reports}))));
    await delay(50);
  }
}
const route = (room,action,token) => "/rooms/"+room.roomId+"/"+action+"?token="+encodeURIComponent(token);
const create = () => request("/rooms?mode=group",{});
async function member(room,name) { return request(route(room,"members",room.guestToken),{name}); }
const owner = room => ({peerId:room.hostPeerId,token:room.hostToken,owner:true});
function rawConnect(room,identity) {
  const socket = new WebSocket(wsBase+"/ws/"+room.roomId+"?"+new URLSearchParams({mode:"group",peer_id:identity.peerId,token:identity.token}));
  raw.push(socket);
  return new Promise((resolve,reject)=>{
    socket.once("error",reject);
    socket.once("message",data=>{assert.equal(JSON.parse(data).type,"group.joined");resolve(socket)});
  });
}

async function setup(room,identity,name,initial) {
  const key = randomUUID(), folder = path.join(root,key);
  await fs.mkdir(folder);
  if (initial !== undefined) await fs.writeFile(path.join(folder,"shared.ts"),initial);
  const peer = {key,folder,localPeerId:identity.peerId,identity,room,
    config:{server:wsBase,roomId:room.roomId,token:identity.token,role:identity.owner?"host":"guest",group:true,
      peerId:identity.peerId,peerName:name,iceServers:[]},
    state:{role:identity.owner?"host":"guest",roomId:room.roomId,group:true,status:"connecting",peers:[]},
    sendData(message,recipient){peer.socket?.send(JSON.stringify({type:"sendData",message,recipient}))},
    roomRequest(body){return request(route(room,"workspace",identity.token),body)},
    reports:[],
    chat:[],
    queued:[]
  };
  peer.locks = new FileLockManager(identity.peerId);
  peer.locks.setBackend(async body=>{
    const data=await request(route(room,"locks",identity.token),body);
    if (data.lock && body.action!=="list") data.lock.path=body.path;
    if (data.status==="waiting") peer.queued.push(body.path);
    return data;
  });
  peer.sync = new WorkspaceSync(peer,peer.locks,message=>peer.reports.push(message),path.join(root,"private",key));
  peer.broker = new WriteBroker(peer.locks,peer.sync,"");
  endpoints.set(key,peer);
  return peer;
}

async function main(){
  root=await fs.mkdtemp(path.join(os.tmpdir(),"collab-group-check-"));
  const room = await create();
  const otherRoom = await create();
  assert.equal(room.mode,"group");
  const alice = await setup(room,owner(room),"Alice","original\n");
  const bob = await setup(room,await member(room,"Bob"),"Bob");
  const carol = await setup(room,await member(room,"Carol"),"Carol");
  const other = await rawConnect(otherRoom,owner(otherRoom));
  await request(route(otherRoom,"workspace",room.hostToken),{action:"manifest",after:-1},403);

  const source = await fs.readFile(path.join(__dirname,"../dist/session.js"),"utf8");
  const render = new Function(source.slice(source.indexOf("function renderSessionHtml("))+"\nreturn renderSessionHtml;")();
  server = http.createServer((req,res)=>{
    res.setHeader("content-type","text/html");
    if (req.url === "/"+shimKey) return res.end([...endpoints.keys()].map(key=>'<iframe src="/'+key+'"></iframe>').join("") +
      '<script>window.addEventListener("message",e=>{if(e.origin===location.origin&&e.data.type==="test.frame"&&/^[a-f0-9-]{36}$/.test(e.data.key)){const frame=document.createElement("iframe");frame.src="/"+e.data.key;document.body.append(frame)}})</script>');
    if (req.url.startsWith("/offline/") && endpoints.has(req.url.slice(9))) {
      return res.end('<script>setTimeout(() => location.replace("/'+req.url.slice(9)+'"),5000)</script>');
    }
    const peer = endpoints.get(req.url.slice(1));
    if (!peer) {res.writeHead(404);res.end();return}
    const shim = `<script nonce="webview">const bridge=new WebSocket("ws://"+location.host+"/${shimKey}/${peer.key}");
      bridge.onmessage=e=>{
        const message=JSON.parse(e.data);
        if(message.type==="test.offline") location.replace("/offline/${peer.key}");
        else if(message.type==="test.frame") window.top.postMessage(message,location.origin);
        else window.postMessage(message,location.origin);
      };
      window.acquireVsCodeApi=()=>({postMessage:m=>{const send=()=>bridge.send(JSON.stringify(m));
      if(bridge.readyState===1)send();else bridge.addEventListener("open",send,{once:true});}});</script>`;
    res.end(render("webview",groupTransport).replace('<script nonce="webview">',shim+'<script nonce="webview">'));
  });
  wss = new WebSocketServer({server});
  wss.on("connection",(socket,req)=>{
    const [,secret,key]=req.url.split("/");
    const peer=endpoints.get(key);
    if(secret!==shimKey || !peer){socket.terminate();return}
    peer.socket=socket;
    socket.on("close",()=>{
      if (peer.socket===socket) {
        peer.state.status="connecting";
        peer.sync.stop();
      }
    });
    socket.on("message",data=>context.run(peer,async()=>{
      try{
        const message=JSON.parse(data);
        if(message.type==="ready") socket.send(JSON.stringify({type:"start",config:peer.config}));
        if(message.type==="group.state") {
          peer.state={...peer.state,status:message.status,peers:message.peers};
          if(message.status==="connected") {peer.sync.peerListChanged();await peer.sync.start()}
          else peer.sync.stop();
        }
        if(message.type==="group.board" || message.type==="group.locks") (peer.events??=[]).push(message.type);
        if(message.type==="group.locks") peer.locks.lockEvent(message.locks);
        if(message.type==="group.changed") await peer.sync.receive({type:"group.changed",revision:message.revision},"");
        if(message.type==="group.data") {
          if(message.message.type.startsWith("chat.")) peer.chat.push(message);
          else await peer.sync.receive(message.message,message.sender);
        }
      }catch(error){failure=error}
    }));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const chrome = process.env.GROUP_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  browser=spawn(chrome,["--headless","--no-first-run","--disable-background-networking","--allow-loopback-in-peer-connection","--disable-features=WebRtcHideLocalIpsWithMdns","--user-data-dir="+path.join(root,"chrome"),"http://127.0.0.1:"+server.address().port+"/"+shimKey],{stdio:"ignore"});
  browser.once("error",error=>{failure=error});
  const peers=[alice,bob,carol];
  const read = (peer,file) => fs.readFile(path.join(peer.folder,file),"utf8").catch(error=>error.code==="ENOENT" ? null : Promise.reject(error));
  await wait(()=>peers.every(peer=>peer.sync.ready && peer.state.peers.length===2),"three synchronized browser peers",42000);
  for (const peer of peers) assert.equal(await read(peer,"shared.ts"),"original\n",peer.reports.join("\n"));
  bob.sendData({type:"chat.part",roomId:room.roomId,test:"room message"});
  await wait(()=>alice.chat.length && carol.chat.length,"group chat delivery");
  assert.equal(carol.chat[0].sender,bob.localPeerId);

  if (benchmark) {
    assert(base.startsWith("http://127.0.0.1:"),"Use a local test coordinator.");
    await context.run(alice,()=>alice.broker.start([]));
    const edits=alice.broker.beginManaged("performance",{
      activity(){},approve:async()=>true,confirmed:async()=>{},canParallelize:()=>true
    },deadline);
    const timings=[];
    try {
      latency=40;
      for (let run=0;run<3;run++) {
        const files=Array.from({length:6},(_,i)=>({path:"part-"+run+"-"+i+".ts",content:"export const n = "+i+";\n"}));
        const start=performance.now();
        await context.run(alice,()=>edits.invoke("create_files",{files}));
        timings.push(Math.round(performance.now()-start));
        await wait(async()=> (await Promise.all(peers.flatMap(peer=>files.map(async file=>
          (await read(peer,file.path))===file.content)))).every(Boolean),"all six files on all three clients");
        assert.equal((await alice.locks.list()).length,0);
      }
      console.log("Six new files with 40 ms added per coordinator request, milliseconds:",timings);
    } finally { latency=0; await edits.close(); }
    return;
  }

  if (process.env.GROUP_TEST_PROJECT==="1") {
    await projectsTest({room,alice,bob,carol,read});
    return;
  }
  const originalVersion = snapshot("original\n").version;
  const held = await alice.locks.acquire("shared.ts",deadline);
  assert.ok(held.fencingToken>0);
  const stale = assert.rejects(context.run(bob,()=>bob.broker.edit("bob-agent","shared.ts",originalVersion,"stale",deadline)),/Stale edit/);
  await wait(()=>bob.queued.length,"Bob queued behind Alice");
  const concurrent = context.run(carol,()=>carol.broker.edit("carol-agent","parallel.ts","missing","parallel",deadline));
  await concurrent;
  const otherLock = await request(route(otherRoom,"locks",otherRoom.hostToken),{action:"acquire",path:"shared.ts",
    ownerId:otherRoom.hostPeerId,requestId:randomUUID()});
  assert.equal(otherLock.status,"acquired");
  const huge = "updated 世界 🌍\n".repeat(5500);
  await context.run(alice,()=>alice.sync.commit(held,originalVersion,huge,deadline));
  await stale;
  await wait(async()=> (await Promise.all(peers.map(peer=>read(peer,"shared.ts")))).every(value=>value===huge),"all copies of the first commit");
  await context.run(bob,()=>bob.broker.edit("bob-agent","shared.ts",snapshot(huge).version,huge+"second",deadline));
  await wait(async()=> (await Promise.all(peers.map(peer=>read(peer,"shared.ts")))).every(value=>value===huge+"second"),"all copies of the queued writer's commit");

  // Disconnect the first replica as the stage starts. The writer should use
  // the other live client without waiting out the 30-second transfer timer.
  const send = alice.sendData;
  const attempts = [];
  alice.sendData = (message,recipient)=>{
    if (message.mode==="stage" && message.path==="failover.ts" && message.index===0) {
      attempts.push(recipient);
      if (attempts.length===1) {
        peers.find(peer=>peer.localPeerId===recipient).socket.send(JSON.stringify({type:"test.offline"}));
        return;
      }
    }
    send(message,recipient);
  };
  try {
    await context.run(alice,()=>alice.broker.edit("failover","failover.ts","missing","confirmed",AbortSignal.timeout(12000)));
  } finally { alice.sendData=send; }
  assert.equal(new Set(attempts).size,2);
  await wait(async()=>peers.every(peer=>peer.sync.ready && peer.state.peers.length===2) &&
    (await Promise.all(peers.map(peer=>read(peer,"failover.ts")))).every(value=>value==="confirmed"),"replica failover and catch-up");

  carol.socket.send(JSON.stringify({type:"test.offline"}));
  await wait(()=>alice.state.peers.length===1,"Carol disconnects");
  await context.run(alice,()=>alice.broker.edit("alice-agent","shared.ts",snapshot(huge+"second").version,"third",deadline));
  assert.equal(await read(carol,"shared.ts"),huge+"second");
  await wait(async()=>await read(carol,"shared.ts")==="third","resynchronization");

  await context.run(alice,()=>alice.broker.start([]));
  const edits = alice.broker.beginManaged("managed-codex",{
    activity(){},approve:async()=>true,confirmed:async()=>{},canParallelize:()=>true
  },deadline);
  const tool = async (name,args) => {
    const response = await fetch(edits.url,{method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}}),signal:deadline});
    return (await response.json()).result;
  };
  try {
    const unsolicited = await tool("write_locked_file",{path:"shared.ts",lease:"none",content:"blocked"});
    assert.equal(unsolicited.isError,true);
    const lock = JSON.parse((await tool("acquire_file_lock",{path:"shared.ts"})).content[0].text);
    const unread = await tool("write_locked_file",{...lock,content:"blocked"});
    assert.equal(unread.isError,true);
    assert.equal((await tool("read_locked_file",lock)).content[0].text,"third");
    assert.equal((await tool("write_locked_file",{...lock,content:"brokered"})).isError,undefined);
    assert.equal(await read(alice,"shared.ts"),"third");
    assert.equal((await tool("release_file_lock",lock)).isError,undefined);
    await wait(async()=> (await Promise.all(peers.map(peer=>read(peer,"shared.ts")))).every(value=>value==="brokered"),"brokered edit");
    const batch=[{path:"src/a.ts",content:"first"},{path:"src/b.ts",content:"second"}];
    const heldFirst = await bob.locks.acquire(batch[0].path,deadline);
    const creating = tool("create_files",{files:batch});
    await wait(()=>alice.queued.includes(batch[0].path),"first new path queued");
    await wait(async()=>await read(alice,batch[1].path)==="second","independent path synced while first is queued",10000);
    assert.equal(await read(alice,batch[0].path),null);
    await bob.locks.release(heldFirst);
    assert.equal((await creating).isError,undefined);
    await wait(async()=> (await Promise.all(peers.map(peer=>read(peer,"src/a.ts")))).every(value=>value==="first"),"queued file sync");
    await wait(async()=> (await Promise.all(peers.map(peer=>read(peer,"src/b.ts")))).every(value=>value==="second"),"batch sync");
    assert.equal((await tool("create_files",{files:[{path:"src/b.ts",content:"bad"}]})).isError,true);
    const opened=JSON.parse((await tool("acquire_file_lock",{path:"src/b.ts",read:true})).content[0].text);
    assert.equal(opened.content,"second");
    const change={path:opened.path,lease:opened.lease,release:true,content:"2"};
    assert.equal((await tool("write_locked_file",{...change,find:"absent"})).isError,true);
    assert.equal((await tool("write_locked_file",{...change,find:"second"})).isError,undefined);
    await wait(async()=> (await Promise.all(peers.map(peer=>read(peer,"src/b.ts")))).every(value=>value==="2"),"targeted change sync");
  } finally { await edits.close(); }

  let finalMember;
  for (let i=3;i<15;i++) {
    finalMember = await member(room,"Member "+(i+1));
    if (fullRoom) {
      const peer = await setup(room,finalMember,"Member "+(i+1));
      alice.socket.send(JSON.stringify({type:"test.frame",key:peer.key}));
    } else await rawConnect(room,finalMember);
  }

  await wait(()=>alice.state.peers.length===14,"15 members in the same room");
  assert.equal((await request(route(room,"members",room.guestToken),{name:"Overflow"},409)).error,"room_full");
  if (fullRoom) {
    const all = [...endpoints.values()];
    await wait(async()=>all.every(peer=>peer.sync.ready) &&
      (await Promise.all(all.map(peer=>read(peer,"shared.ts")))).every(value=>value==="brokered"),"15 browser peers catch up",50000);
    const content = "Fan out to all 15 devices 🌍\n".repeat(10000);
    await context.run(alice,()=>alice.broker.edit("fan-out","fifteen.ts","missing",content,deadline));
    await wait(async()=> (await Promise.all(all.map(peer=>read(peer,"fifteen.ts")))).every(value=>value===content),
      "15 browser peers receive the same committed file",55000);
  }

  const leaseBody={action:"acquire",ownerId:finalMember.peerId,requestId:randomUUID(),path:"revocation.ts"};
  assert.equal((await request(route(room,"locks",finalMember.token),leaseBody)).status,"acquired");
  const waiting={...leaseBody,ownerId:alice.localPeerId,requestId:randomUUID()};
  assert.equal((await request(route(room,"locks",room.hostToken),waiting)).status,"waiting");
  const oldInvite = await request(route(room,"workspace",room.hostToken),{action:"revoke",peerId:finalMember.peerId});
  assert.equal((await request(route(room,"members",room.guestToken),{name:"Old link"},401)).error,"invalid_room_invite");
  await wait(()=>alice.state.peers.length===13,"member removal");
  assert.equal((await request(route(room,"workspace",finalMember.token),{action:"manifest",after:-1},403)).error,"member_not_connected");
  const granted=await request(route(room,"locks",room.hostToken),{...waiting,action:"poll"});
  assert.equal(granted.status,"acquired");
  await request(route(room,"locks",room.hostToken),{...granted.lock,action:"release"});
  const replacement = await request(route(room,"members",oldInvite.invite),{name:"New member"});
  await rawConnect(room,replacement);
  await wait(()=>alice.state.peers.length===14,"replacement member joins");
  const isolated=await request(route(otherRoom,"workspace",otherRoom.hostToken),{action:"manifest",after:-1});
  assert.equal(isolated.heads.length,0);
  assert.equal((await alice.locks.list()).length,0);
  other.close();
  console.log("PASS: "+(fullRoom ? "15 real WebRTC clients" : "three real WebRTC clients and 15 authenticated room sockets")+", membership cap, room isolation, shared chat, chunked file writes, lock contention, parallel writes, reconnect, strict managed writes and invite rotation.");
}
async function projectsTest({room,alice,bob,carol,read}) {
  const {execFileSync}=require("node:child_process");
  const remote=path.join(root,"checkpoint.git");
  execFileSync("git",["init","--bare","-q",remote]);
  const dest={remote,project:"demo"};
  const peers=[alice,bob,carol];
  const project=p=>new Project(p,p.sync,p.broker,()=>{});
  const actions=(peer,body,status=200)=>request(route(room,"workspace",peer.identity.token),body,status);
  const a=project(alice),b=project(bob);
  const tasks=(await a.board({action:"task",op:"create",goal:"Run the demo",items:[
    {title:"Update shared",assignee:bob.localPeerId},{title:"Add support",assignee:alice.localPeerId},{title:"Later"}
  ]})).tasks;
  await wait(()=>bob.events?.includes("group.board"),"board notification");
  const forbidden={action:"task",op:"start",id:tasks[0].id,revision:1,model:"Test"};
  assert.equal((await actions(carol,forbidden,409)).error,"task_unavailable");
  const claim={action:"task",op:"assign",id:tasks[2].id,revision:1};
  await actions(carol,{...claim,assignee:carol.localPeerId});
  assert.equal((await actions(bob,{...claim,assignee:bob.localPeerId},409)).error,"task_changed");
  const choice={provider:"vscode/demo",key:"vscode/demo",label:"Test model"};
  mock.extensions={getExtension(){}};
  mock.ProgressLocation={Notification:1};
  mock.LanguageModelChatMessage={User:text=>text};
  mock.window.withProgress=async(_,fn)=>fn({report(){}},{onCancellationRequested:()=>({dispose(){}})});
  mock.lm={selectChatModels:async()=>[{id:"demo",name:"Test model",vendor:"test",async sendRequest([input]){
    const peer=context.getStore();
    const file=peer===bob?"shared.ts":"helper.ts";
    const value=peer===bob?"from Bob":"from Alice";
    const answer=peer===alice ? {changes:[{path:file,content:value},{path:"additional.ts",content:"second draft"}],summary:"Drafted two files",done:true}
      : input.includes('"lockedPath":"'+file+'"')
      ? {changes:[{path:file,content:value}],summary:"Drafted "+file,done:true}
      : {lock:file};
    if(answer.changes) {
      await delay(300);
      assert.equal(await read(peer,file),peer===bob?"original\n":null);
    }
    return {text:(async function*(){yield JSON.stringify(answer)})()};
  }}]};
  require("../dist/runner").installedCLI=async()=>undefined;
  const run=async(peer,task)=>context.run(peer,async()=>{
    await peer.broker.start([]);
    const chat=new RoomChat({get:(_,d)=>d,update:async()=>{}},()=>({id:room.roomId,ready:true,peers:peer.state.peers,status:"connected"}),
      t=>runManaged(peer.sync,peer.broker,{appendLine(){}},t));
    await project(peer).run(task,chat,choice);
  });
  await Promise.all([run(bob,tasks[0]),run(alice,tasks[1])]);
  await wait(()=>carol.events?.includes("group.locks"),"lock event");
  const board=await b.board();
  const [review,other]=board.tasks;
  assert.equal(review.state,"review");
  assert.equal(other.state,"review");
  assert.equal(review.model,"Test model");
  assert.equal(await read(alice,"shared.ts"),"original\n");
  assert.equal(await read(alice,"helper.ts"),null);
  assert.equal((await actions(alice,{action:"task",op:"complete",id:review.id,revision:review.revision},409)).error,"proposal_not_applied");
  const edits=await context.run(alice,()=>a.edits(review));
  assert.equal(edits[0].content,"from Bob");
  await context.run(alice,()=>a.apply(edits,review));
  await wait(async()=>await read(carol,"shared.ts")==="from Bob","review integration");
  await fs.writeFile(path.join(carol.folder,"shared.ts"),"private local edit");
  const checkpoint=await context.run(alice,()=>a.checkpoint("Review and resume"));
  checkpoint.project.notes.push("Handoff: test the recovered app");
  assert.equal(checkpoint.files.get("shared.ts").content,"from Bob");
  assert.equal(checkpoint.drafts.size,2);
  const id=await git.save(dest,undefined,checkpoint,deadline);
  await context.run(bob,()=>bob.broker.edit("change","shared.ts",snapshot("from Bob").version,"newer",deadline));
  await wait(()=>carol.sync.projectSync.issues.length,"local conflict");
  assert.equal(await read(carol,"shared.ts"),"private local edit");
  await context.run(carol,async()=>{
    const group=carol.sync.projectSync;
    const {local,remote}=await group.compare("shared.ts");
    await group.repair("shared.ts",local,remote);
    assert.equal(group.issues.length,0);
  });
  assert.equal(await read(carol,"shared.ts"),"newer");
  const backup=path.join(root,"private",carol.key,"join-backups");
  assert.equal(await fs.readFile(path.join(backup,(await fs.readdir(backup))[0],"shared.ts"),"utf8"),"private local edit");
  await wait(async()=>await read(alice,"shared.ts")==="newer","rollback base");
  const diff=await context.run(alice,()=>a.differences(checkpoint));
  assert.equal(diff.length,1);
  await context.run(alice,()=>a.apply(diff));
  await wait(async()=>await read(bob,"shared.ts")==="from Bob","rollback");
  const recoveredRoom=await create();
  const fresh=await setup(recoveredRoom,owner(recoveredRoom),"Fresh");
  fresh.restore=await git.load(dest,id,deadline);
  for(const p of peers) {p.sync.stop();p.broker.dispose();p.locks.dispose()}
  alice.socket.send(JSON.stringify({type:"test.frame",key:fresh.key}));
  await wait(()=>fresh.sync.ready,"recovered room");
  assert.equal(await read(fresh,"shared.ts"),"from Bob");
  assert.equal(fresh.state.peers.length,0);
  const state=await project(fresh).board({action:"board",includeNotes:true});
  assert.equal(state.tasks[0].state,"done");
  assert.equal(state.tasks[1].state,"review");
  assert.equal(state.tasks[2].assignee,"");
  assert.ok(state.notes.includes("Handoff: test the recovered app"));
  const recovered = await project(fresh).edits(state.tasks[1]);
  assert.deepEqual(Object.fromEntries(recovered.map(edit=>[edit.path,edit.content])),{"helper.ts":"from Alice","additional.ts":"second draft"});
  console.log("PASS: two parallel simulated models over real WebRTC, assignments, stale claims, lock events, remote review, repair with backup, rollback, Git recovery to a new empty folder and room including pending drafts and handoffs.");
}
main().catch(error=>{console.error(error);process.exitCode=1}).finally(async()=>{
  for(const peer of endpoints.values()){peer.broker.dispose();peer.sync.dispose();peer.locks.dispose()}
  for(const ws of raw) ws.terminate();
  for(const ws of wss?.clients ?? []) ws.terminate();
  browser?.kill();
  wss?.close();
  server?.close();
  if(root) await fs.rm(root,{recursive:true,force:true,maxRetries:3});
});
