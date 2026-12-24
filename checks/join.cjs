// Offline join regression tests. Each simulated window owns a real temporary folder.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { AsyncLocalStorage } = require("node:async_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const Module = require("node:module");
const original = Module._load;
const context = new AsyncLocalStorage();
const current = () => context.getStore();
const workspace = {
  isTrusted:true,
  get workspaceFolders() { return [{uri:{scheme:"file",fsPath:current().folder}}]; },
  get textDocuments() { return current().dirty || []; },
  async findFiles() {
    const root = current().folder;
    const list = await fs.readdir(root,{recursive:true,withFileTypes:true});
    return list.filter(d=>!d.isDirectory()).map(d=>({fsPath:path.join(d.parentPath,d.name)}));
  },
  registerTextDocumentContentProvider(scheme,provider) {
    current().provider = provider;
    return {dispose(){ current().provider = undefined; }};
  }
};
const ui = {
  withProgress:async (_,run)=>run({report(){}},{onCancellationRequested:()=>({dispose(){}})}),
  showWarningMessage:async (message,opts)=>{
    const peer = current();
    assert.ok(opts.modal);
    assert.equal(peer.sync.ready,false);
    peer.summary = opts.detail;
    if (message.includes("cannot be shared")) {
      if (peer.opts.declineSkip) return;
      return "Skip files and continue";
    }
    if (peer.opts.approve) return peer.opts.approve(peer);
    return "Share files";
  },
  showQuickPick:async (items,options)=>{
    const peer = current();
    if (peer.opts.preview && !peer.diff) return items[0];
    if (peer.role==="guest" && peer.opts.rejectChoice) return;
    return items.find(item=>item.winner===(peer.opts.winner || "host"));
  },
  showInformationMessage:async ()=>"Continue review"
};
const vscode = {workspace,window:ui,ProgressLocation:{Notification:1},Uri:{from:v=>v},
  commands:{async executeCommand(command,left,right) {
    assert.equal(command,"vscode.diff");
    const peer = current();
    peer.diff = [left,right].map(uri=>peer.provider.provideTextDocumentContent(uri));
  }}};
Module._load = function(id,...rest) { return id==="vscode" ? vscode : original.call(this,id,...rest); };
const {WorkspaceSync} = require("../dist/workspaceSync");
const {FileLockManager} = require("../dist/locks");
const {WriteBroker} = require("../dist/writeBroker");
Module._load = original;
const read = (peer,file) => fs.readFile(path.join(peer.folder,file),"utf8");
async function write(peer,file,content) {
  const dest = path.join(peer.folder,file);
  await fs.mkdir(path.dirname(dest),{recursive:true});
  await fs.writeFile(dest,content);
}
async function run(name, host, guest, opts, check) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"join-check-"));
  const grants = new Map(), packets = [], errors = [];
  const peers = [];
  let fence = 0;
  try {
    for (const role of ["host","guest"]) {
      const other = role==="host" ? "guest" : "host";
      const peer = {role,opts,localPeerId:role,folder:path.join(root,role),storage:path.join(root,role+"-backups"),
        state:{role,status:"connected",roomId:"local",remotePeerId:other},
        sendData(data) {
          const packet = JSON.parse(JSON.stringify(data));
          const receiver = peers.find(p=>p.role===other);
          packets.push(packet);
          if (opts.modify) opts.modify(packet,peer,receiver);
          const deliver=()=>setImmediate(()=>context.run(receiver,()=>receiver.sync.receive(packet,role).catch(e=>errors.push(e))));
          if (opts.holdAck && packet.type==="file.ack") opts.holdAck(deliver);
          else deliver();
        }};
      const locks = peer.locks = new FileLockManager(role);
      locks.setBackend(async req=>{
        const held = grants.get(req.path);
        switch(req.action) {
          case "list": return {locks:[...grants.values()]};
          case "acquire":
          case "poll": {
            if (held) { opts.waited?.(role); return {status:"waiting",lock:held}; }
            assert.equal(held,undefined);
            const lock = {...req,fencingToken:++fence,expiresAt:Date.now()+30000};
            grants.set(req.path,lock);
            return {status:"acquired",lock};
          }
          case "validate": return {valid:held?.requestId===req.requestId};
          case "release":
            assert.ok(packets.some(p=>(p.step==="saved" && p.request===req.requestId) ||
              (p.type==="file.ack" && p.path===req.path)));
            grants.delete(req.path);
            return {status:"released"};
          default: throw Error(req.action);
        }
      });
      peer.sync = new WorkspaceSync(peer,locks,m=>peer.report=m,peer.storage);
      peers.push(peer);
      await fs.mkdir(peer.folder);
      for (const [file,text] of Object.entries(role==="host" ? host : guest)) await write(peer,file,text);
    }
    const [a,b] = peers;
    if (opts.setup) await opts.setup(a,b);
    await Promise.all(peers.map(p=>context.run(p,()=>p.sync.start())));
    const deadline = Date.now()+15000;
    while (peers.some(p=>!p.report)) {
      if (Date.now()>deadline || errors.length) throw errors[0] || Error("Join timed out: "+name+" "+peers.map(p=>p.report));
      await delay(5);
    }
    assert.deepEqual(errors,[]);
    for (const p of peers) assert.equal(p.sync.ready,!opts.blocked,name+" "+p.report);
    if (!opts.blocked) assert.equal(grants.size,0);
    await check(a,b,packets,grants);
    console.log("PASS:",name);
  } finally {
    for (const p of peers) { p.sync.dispose(); p.locks.dispose(); }
    await fs.rm(root,{recursive:true,force:true});
  }
}

async function main() {
  const host = {"same.ts":"shared","src/test.ts":"local","host.md":"only here",".env":"never"};
  const guest = {"same.ts":"shared","src/test.ts":"remote","guest.md":"only there"};
  await run("identical folders skip review",host,host,{},async(a,b,packets)=>{
    assert.equal(packets.length,2);
    assert.ok(!a.summary && !b.summary);
  });
  await run("both directions, compare, conflict approval and backup",host,guest,{preview:true},async(a,b,packets)=>{
    for(const peer of [a,b]) {
      assert.deepEqual(peer.diff,["local","remote"]);
      assert.equal(await read(peer,"src/test.ts"),"local");
      assert.equal(await read(peer,"host.md"),"only here");
      assert.equal(await read(peer,"guest.md"),"only there");
      assert.match(peer.summary,/Send 1 .*Receive 1 .*Compare 1/);
    }
    const backup = path.join(b.storage,"join-backups");
    assert.equal(await fs.readFile(path.join(backup,(await fs.readdir(backup))[0],"src/test.ts"),"utf8"),"remote");
    assert.ok(!JSON.stringify(packets).includes(".env"));
    assert.equal(packets.filter(p=>p.step==="saved" && p.version).length,3);
  });
  await run("empty guest, maximum file, empty file and unsupported files",
    {"new.ts":"\x01".repeat(32768),"empty.md":"","big.ts":"a".repeat(4*1024*1024+1),"node_modules/pkg/index.js":"ignored"},
    {},{},async(a,b,packets)=>{
      assert.equal((await read(b,"new.ts")).length,32768);
      assert.equal(await read(b,"empty.md"),"");
      assert.equal(b.sync.canSync("big.ts"),false);
      assert.deepEqual((await fs.readdir(b.folder)).sort(),["empty.md","new.ts"]);
      assert.ok(packets.every(p=>Buffer.byteLength(JSON.stringify(p))<60000));
    });
  await run("large Unicode files join and live edits use bounded chunks",
    {"package-lock.json":"🙂é".repeat(24000),"a.ts":"first"},
    {"b.ts":"second"},{},async(a,b,packets)=>{
      assert.equal(await read(b,"package-lock.json"),"🙂é".repeat(24000));
      const lock=await a.locks.acquire("a.ts",new AbortController().signal);
      try {
        const {snapshot}=require("../dist/syncFiles");
        const content="漢🙂".repeat(20000);
        await context.run(a,()=>a.sync.commit(lock,snapshot("first").version,content,new AbortController().signal));
        assert.equal(await read(b,"a.ts"),content);
        assert.ok(packets.filter(p=>p.type==="file.chunk").length>1);
        assert.ok(packets.every(p=>Buffer.byteLength(JSON.stringify(p))<60000));
      } finally {await a.locks.release(lock);}
    });
  let heldAck, waiting;
  await run("competing writers wait for peer acknowledgement and reject stale content",
    {"shared.ts":"original"},{"shared.ts":"original"},
    {holdAck:deliver=>{heldAck=deliver},waited:role=>{waiting=role}},async(a,b,packets,grants)=>{
      const {snapshot}=require("../dist/syncFiles");
      const signal=AbortSignal.timeout(10000);
      const first=context.run(a,()=>new WriteBroker(a.locks,a.sync,"").edit("agent-a","shared.ts",snapshot("original").version,"first",signal));
      while(!heldAck){signal.throwIfAborted();await delay(10)}
      const second=context.run(b,()=>new WriteBroker(b.locks,b.sync,"").edit("agent-b","shared.ts",snapshot("original").version,"second",signal));
      const rejected=assert.rejects(second,/Stale edit/);
      while(!waiting){signal.throwIfAborted();await delay(10)}
      assert.equal(waiting,"guest");
      assert.equal(grants.get("shared.ts").ownerId,"host");
      assert.ok(packets.some(p=>p.type==="file.ack")); // Delivery is deliberately held.
      heldAck();
      await Promise.all([first,rejected]);
      assert.equal(await read(a,"shared.ts"),"first");
      assert.equal(await read(b,"shared.ts"),"first");
      assert.equal(grants.size,0);
    });
  await run("oversized file can be skipped without changing either copy",
    {"package-lock.json":"a".repeat(4*1024*1024+1),"shared.ts":"hello"},
    {"package-lock.json":"small","guest.ts":"guest"}, {},
    async(a,b,packets)=>{
      assert.equal((await read(a,"package-lock.json")).length,4*1024*1024+1);
      assert.equal(await read(b,"package-lock.json"),"small");
      assert.equal(await read(b,"shared.ts"),"hello");
      assert.equal(await read(a,"guest.ts"),"guest");
      assert.equal(a.sync.canSync("package-lock.json"),false);
      assert.equal(b.sync.canSync("package-lock.json"),false);
      assert.ok(!packets.some(p=>p.step==="copy" && p.file==="package-lock.json"));
    });
  await run("skipping requires both approvals",
    {"package-lock.json":"a".repeat(4*1024*1024+1)}, {"package-lock.json":"small"},
    {blocked:true,declineSkip:true},async(a,b,packets)=>{
      assert.equal(await read(b,"package-lock.json"),"small");
      assert.ok(!packets.some(p=>p.step==="copy"));
    });
  await run("decline before content sharing",host,guest,{blocked:true,approve:p=>p.role==="guest"?undefined:"Share files"},
    async(a,b,packets)=>{
      assert.ok(!packets.some(p=>p.bytes || p.part));
      assert.equal(await read(b,"src/test.ts"),"remote");
    });
  await run("guest veto prevents every write",host,guest,{blocked:true,rejectChoice:true},async(a,b,packets)=>{
    assert.ok(!packets.some(p=>p.step==="copy"));
    await assert.rejects(read(a,"guest.md"),{code:"ENOENT"});
    assert.equal(await read(b,"src/test.ts"),"remote");
  });
  await run("edited during review",host,guest,{blocked:true,approve:async p=>{
    if (p.role==="guest") await write(p,"src/test.ts","unreviewed");
    return "Share files";
  }},async(a,b)=>assert.equal(await read(b,"src/test.ts"),"unreviewed"));
  await run("dirty buffer blocks copy",{"a.ts":"new"},{},{blocked:true,setup:(a,b)=>{
    b.dirty=[{isDirty:true,uri:{scheme:"file",fsPath:path.join(b.folder,"a.ts")}}];
  }},async(a,b)=>assert.deepEqual(await fs.readdir(b.folder),[]));
  for (const [field,value] of [["part","dGFtcGVy"],["file","../outside.ts"],["fence",999]]) {
    await run("reject wrong "+field,{"a.ts":"safe"},{},{blocked:true,modify:packet=>{
      if(packet.step==="copy" && packet.part)packet[field]=value;
    }},async(a,b)=>assert.deepEqual(await fs.readdir(b.folder),[]));
  }
  await run("incorrect acknowledgement blocks readiness and release",{"a.ts":"safe"},{},{blocked:true,modify:packet=>{
    if(packet.step==="saved" && packet.request) packet.request="wrong";
  }},async(a,b,packets,grants)=>assert.equal(grants.size,1));
  await run("later disk edit fails final verification",{"a.ts":"initial","b.ts":"same"},{"b.ts":"same"},{blocked:true,modify:(packet,peer)=>{
    if(packet.step==="saved" && packet.request) require("node:fs").writeFileSync(path.join(peer.folder,"b.ts"),"changed");
  }},async(a,b)=>assert.equal(await read(b,"b.ts"),"changed"));
  await run("invalid inventory cannot request a write",{"a.ts":"initial"},{},{blocked:true,modify:packet=>{
    if(packet.step==="inventory" && packet.entries.length) packet.entries[0][0]="../escape.ts";
  }},async(a,b,packets)=>assert.ok(!packets.some(p=>p.step==="copy")));
  await run("case collision",{"Src/a.ts":"one"},{"src/b.ts":"two"},{blocked:true},
    async(a,b)=>assert.ok(!a.summary && !b.summary));
  await run("symlink parent prohibited",{"linked/test.ts":"danger"},{},{blocked:true,setup:async(a,b)=>{
    await fs.symlink(a.folder,path.join(b.folder,"linked"),"dir");
  }},async(a,b,packets)=>assert.ok(!packets.some(p=>p.step==="copy")));
  await run("older build mismatch stays paused",host,guest,{blocked:true,modify:packet=>delete packet.join},
    async(a,b,packets)=>assert.equal(packets.length,2));
  const many = Object.fromEntries(Array.from({length:320},(_,i)=>["pages/file"+i+".ts","a"]));
  await run("paged manifest with unequal lengths",many,{}, {blocked:true,approve:()=>undefined},
    async(a,b,packets)=>assert.ok(packets.filter(p=>p.step==="inventory").length>=4 && (a.summary||b.summary)));
}
main().catch(e=>{console.error(e); process.exitCode=1;});
