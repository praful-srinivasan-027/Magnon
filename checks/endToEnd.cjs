// Run on macOS with Chrome, a signed-in Codex CLI, and the hosted coordinator.
// Only synthetic source and prompts are used. No real project is opened.
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { WebSocketServer } = require("ws");
const Module = require("node:module");
const original = Module._load;
const peers = new Map();
const base = "https://agent-collab-signaling.agent-collab-vscode.workers.dev";
const control = randomUUID();
const join = process.argv.includes("--join");
const race = process.argv.includes("--race");
const codexFirst = process.argv.includes("--codex-first");
const context = new (require("node:async_hooks").AsyncLocalStorage)();
const names = {host:"Codex",guest:"Antigravity"};
const started = performance.now();
const trace = [];
function record(role, event, fence) {
  const at = Math.round(performance.now()-started);
  trace.push({role,event,at,fence});
  console.log(at+"ms",names[role],event,fence ?? "");
}
const baseline = "export const base = 1;\n";
const file = "shared.ts";
const waiters = new Set();
let bothReady;
const barrier = new Promise(resolve => {bothReady=resolve;});
let failure, delayed = false;
const mock = {workspace:{isTrusted:true,textDocuments:[],findFiles: async()=>[]},
  extensions:{getExtension:()=>undefined},ProgressLocation:{Notification:1},window:{
    showWarningMessage:async (message, options) => {
      assert.ok(join && options.modal && options.detail.includes("shared.ts"));
      return "Share files";
    },
    showQuickPick:async choices=>{
      if (join) return choices.find(c=>c.winner==="guest");
      const label = race ? names[context.getStore()] : "Codex";
      if (choices.some(c=>c.id !== undefined)) return choices.find(c=>c.id === "") || choices[0];
      const provider = choices.find(c=>c.label===label);
      assert.ok(provider,"Missing CLI for "+label);
      return provider;
    },
    showInputBox:async()=>race ? "Read shared.ts. Preserve every existing line exactly. Append just one new line at the end: export const "+(context.getStore()==="host"?"alpha = 2;":"beta = 3;")+" End the file with a newline. Do not duplicate the line. Return the JSON requested by the harness." : "Create math.ts containing exactly export const value = 42; and write README.md containing a one-line explanation of value. Respond in the requested JSON format.",
    showInformationMessage:async(message,options)=>{
      if(race && options?.modal) {
        const role=context.getStore();
        assert.match(options.detail,/Update shared\.ts/);
        if(!waiters.has(role)){
          record(role,"first plan approved");
          waiters.add(role);
          if(waiters.size===2) bothReady();
          await barrier;
          if(failure) throw failure;
          if(codexFirst && role==="guest") {
            const deadline=Date.now()+6000;
            while(!trace.some(e=>e.role==="host"&&e.event==="acquired")){
              if(Date.now()>deadline) throw Error("Codex never received the first grant.");
              await new Promise(done=>setTimeout(done,20));
            }
          }
        } else record(role,"revised plan approved");
      }
      return "Apply and sync";
    },
    withProgress:async(opts,fn)=>fn({report(){}},{onCancellationRequested:()=>({dispose(){}})})
  }};
Module._load=function(id,...args){return id==="vscode"?mock:original.call(this,id,...args)};
const {FileLockManager}=require("../dist/locks");
const {WorkspaceSync}=require("../dist/workspaceSync");
const {WriteBroker}=require("../dist/writeBroker");
const {runManaged}=require("../dist/harness");
const {mcpEndpoint}=require("../dist/agentBridge");
Module._load=original;
let chrome, root, server, wss;
const timeout = AbortSignal.timeout(210000);
timeout.addEventListener("abort",()=>{failure=Error("Test deadline reached");bothReady();});
async function main(){
  root=await fs.mkdtemp(path.join(os.tmpdir(),"managed-room-"));
  const room=await (await fetch(base+"/rooms",{method:"POST",signal:timeout})).json();
  assert.ok(room.roomId);
  const src=await fs.readFile(path.join(__dirname,"../dist/session.js"),"utf8");
  const render=new Function(src.slice(src.indexOf("function renderSessionHtml("))+"\nreturn renderSessionHtml;")();
  for(const role of ["host","guest"]){
    const token=room[role+"Token"], localPeerId=randomUUID();
    const config={role,roomId:room.roomId,server:base.replace("https:","wss:"),peerName:role,peerId:localPeerId,token,iceServers:[{urls:"stun:stun.cloudflare.com:3478"}]};
    const folder=path.join(root,role);
    await fs.mkdir(folder);
    if(join) {
      await fs.writeFile(path.join(folder,file),role);
      await fs.writeFile(path.join(folder,role+".ts"),role+" only");
    }
    if(race) await fs.writeFile(path.join(folder,file),baseline);
    const session={config,folder,localPeerId,state:{role,roomId:room.roomId,status:"connected"},
      sendData(message){
        if(race && message.type==="file.publish") record(role,"published",message.fence);
        if(race && message.type==="file.ack" && !delayed) {
          delayed=true;
          record(role,"withholding first ACK for 2 seconds",message.fence);
          setTimeout(()=>{record(role,"sent first ACK",message.fence); session.send({type:"sendData",message});},2000);
          return;
        }
        session.send({type:"sendData",message});
      }};
    const locks=new FileLockManager(localPeerId);
    locks.setBackend(async payload=>{
      if(race && payload.action==="acquire")record(role,"requested");
      if(race && payload.action==="release")record(role,"release requested",payload.fencingToken);
      const r=await fetch(base+"/rooms/"+room.roomId+"/locks?token="+encodeURIComponent(token),{
       method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:timeout});
      assert.ok(r.ok);
      const result=await r.json();
      if(race && ["waiting","acquired","released"].includes(result.status)) record(role,result.status,result.lock?.fencingToken ?? payload.fencingToken);
      return result;
    });
    const sync=new WorkspaceSync(session,locks,console.log,path.join(root,role+"-private"));
    const broker=new WriteBroker(locks,sync,mcpEndpoint(config.server,room.roomId,token));
    Object.assign(session,{locks,sync,broker});
    peers.set(role,session);
  }
  server=http.createServer((req,res)=>{
    res.setHeader("content-type","text/html");
    if(req.url==="/"+control) return res.end('<iframe src="/host"></iframe><iframe src="/guest"></iframe>');
    const role=req.url.slice(1);
    if(!peers.has(role)) {res.writeHead(404);return res.end()}
    const shim=`<script nonce="webview">const bridge=new WebSocket("ws://"+location.host+"/${control}/${role}");
      bridge.onmessage=e=>window.postMessage(JSON.parse(e.data),location.origin);
      window.acquireVsCodeApi=()=>({postMessage:m=>{const send=()=>bridge.send(JSON.stringify(m));
        if(bridge.readyState===1)send();else bridge.addEventListener("open",send,{once:true});}});</script>`;
    res.end(render("webview").replace('<script nonce="webview">',shim+'<script nonce="webview">'));
  });
  wss=new WebSocketServer({server});
  wss.on("connection",(socket,req)=>{
    const [,key,role]=req.url.split("/");
    console.log("Webview attached",role);
    const p=peers.get(role);
    if(!p||key!==control||req.headers.origin!=="http://127.0.0.1:"+server.address().port)return socket.close();
    p.send=msg=>socket.send(JSON.stringify(msg));
    socket.on("message",data=>{
      const m=JSON.parse(data);
      if(m.type!=="data") console.log(role,m.type,m.status || "");
      if(m.type==="ready")p.send({type:"start",config:p.config});
      if(m.type==="peer")p.state.remotePeerId=m.id;
      if(m.type==="data")context.run(role,()=>void p.sync.receive(m.message,p.state.remotePeerId).catch(e=>console.error(e.message)));
    });
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  chrome=spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",["--headless","--no-first-run","--disable-background-networking","--user-data-dir="+path.join(root,"browser"),"http://127.0.0.1:"+server.address().port+"/"+control],{stdio:"ignore"});
  const wait=async(predicate,ms)=>{const until=Date.now()+ms;while(!predicate()){if(Date.now()>until)throw Error("Timed out waiting for WebRTC or manifests.");await new Promise(r=>setTimeout(r,100))}};
  const [a,b]=peers.values();
  await wait(()=>a.state.remotePeerId===b.localPeerId&&b.state.remotePeerId===a.localPeerId,30000);
  const select=p=>{
    mock.workspace.workspaceFolders=[{uri:{scheme:"file",fsPath:p.folder}}];
    if(join) mock.workspace.findFiles=async()=>{
      const folder=peers.get(context.getStore()).folder;
      return (await fs.readdir(folder)).map(f=>({fsPath:path.join(folder,f)}));
    };
    if(race) mock.workspace.findFiles=async()=>[{fsPath:path.join(p.folder,file)}];
  };
  for(const p of peers.values())await context.run(p.config.role, async()=>{select(p);await p.broker.start([]);await p.sync.start();});
  await wait(()=>a.sync.ready&&b.sync.ready,join ? 60000 : 7000);
  if(join) {
    for (const p of [a,b]) {
      assert.equal((await p.sync.read("host.ts")).content,"host only");
      assert.equal((await p.sync.read("guest.ts")).content,"guest only");
      assert.equal((await p.sync.read(file)).content,"guest");
    }
    const backup=path.join(root,"host-private","join-backups");
    assert.equal(await fs.readFile(path.join(backup,(await fs.readdir(backup))[0],file),"utf8"),"host");
    const previous=await a.sync.read(file);
    await a.broker.edit("synthetic",file,previous.version,"after join",timeout);
    assert.equal((await b.sync.read(file)).content,"after join");
    assert.equal((await b.locks.list()).length,0);
    console.log("PASS: Two-way join, guest conflict winner, backup, subsequent broker edit and no remaining locks across WebRTC.");
    return;
  }
  if(race){
    const runs=[a,b].map(p=>context.run(p.config.role,async()=>{
      select(p);
      try {await runManaged(p.sync,p.broker,{appendLine:console.log});}
      catch(error){failure=error;bothReady();throw error;}
    }));
    const outcomes=await Promise.allSettled(runs);
    for(const outcome of outcomes) if(outcome.status==="rejected")throw outcome.reason;
    const first=trace.find(e=>e.event==="acquired");
    const wait=trace.find(e=>e.event==="waiting");
    assert.ok(wait && first && wait.role!==first.role, "No actual wait on a competing lease");
    const grant=trace.find(e=>e.event==="acquired"&&e.role===wait.role);
    const ack=trace.find(e=>e.event==="sent first ACK");
    const release=trace.find(e=>e.event==="release requested");
    assert.ok(grant && ack && release && wait.at<ack.at && ack.at<=release.at && release.at<=grant.at);
    assert.ok(first.fence===wait.fence && grant.fence>first.fence);
    assert.ok(trace.some(e=>e.role===wait.role&&e.event==="revised plan approved"));
    assert.equal(trace.filter(e=>e.event==="published").length,2);
    const output=await fs.readFile(path.join(a.folder,file),"utf8");
    assert.equal(output,await fs.readFile(path.join(b.folder,file),"utf8"));
    assert.deepEqual(output.trim().split(/\r?\n/).sort(),[baseline.trim(),"export const alpha = 2;","export const beta = 3;"].sort());
    assert.equal((await b.locks.list()).length,0);
    console.log("PASS: "+names[wait.role]+" waited "+(grant.at-wait.at)+"ms from first waiting reply to grant. Both files match, no leases remain.");
    console.log(output);
    return;
  }
  select(a);
  await runManaged(a.sync,a.broker,{appendLine:console.log});
  for(const f of ["math.ts","README.md"]){
    const expected=await fs.readFile(path.join(a.folder,f),"utf8");
    assert.ok(expected.length);
    assert.equal(await fs.readFile(path.join(b.folder,f),"utf8"),expected);
  }
  assert.match(await b.broker.memory("handoff"),/math.ts/);
  assert.equal((await b.locks.list()).length,0);
  console.log("PASS: Codex managed run, 2 files across WebRTC, guest handoff and no remaining locks.");
}
main().catch(e=>{console.error(e.message);process.exitCode=1}).finally(async()=>{
  for(const p of peers.values()){p.broker.dispose();p.sync.dispose();p.locks.dispose()}
  for(const socket of wss?.clients??[])socket.terminate();
  wss?.close();server?.close();
  if(chrome&&chrome.exitCode===null){chrome.kill();await new Promise(r=>chrome.once("exit",r))}
  if(root)await fs.rm(root,{recursive:true,force:true,maxRetries:5});
});
