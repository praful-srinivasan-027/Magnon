const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const cp = require("../dist/checkpoints");
const {snapshot} = require("../dist/syncFiles");
const {Draft,integrate} = require("../dist/draft");
const {projectData,restoreTasks} = require("../dist/projectState");
const signal = AbortSignal.timeout(60000);
async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),"collab-git-"));
  try {
    const remote=path.join(temp,"shared.git");
    execFileSync("git",["init","-q","--bare",remote]);
    const dest={remote,project:"demo"};
    const pending=snapshot("draft\n");
    const files=new Map([["src/a.ts",snapshot("\ufeffone\r\n🍉")],[".gitignore",snapshot("src/\n")],
      ["app/package-lock.json",snapshot("{}")],["app/package.json",snapshot('{"engines":{"node":"22"},"scripts":{"dev":"vite"}}')]]);
    const project={notes:["Handoff line"],tasks:[{state:"review",title:"Finish",goal:"Demo",model:"Test",note:"Ready",
      changes:[{path:"draft.ts",base:"missing",version:pending.version}]}]};
    const data={files,drafts:new Map([[pending.version,pending]]),project,label:"First snapshot"};
    assert.deepEqual(await cp.projects(remote,signal),[]);
    const first=await cp.save(dest,undefined,data,signal);
    assert.deepEqual(await cp.projects(remote,signal),[{name:"demo",id:first}]);
    const fresh=await cp.load(dest,first,signal);
    assert.deepEqual(fresh.files,files);
    assert.deepEqual(fresh.project,project);
    assert.deepEqual(fresh.drafts,data.drafts);
    assert.equal(fresh.runtime[0].install,"npm ci");
    assert.equal(fresh.runtime[0].node,"22");
    assert.deepEqual(fresh.runtime[0].scripts,["dev"]);
    const second=await cp.save(dest,first,{...data,label:"Next snapshot"},signal);
    await assert.rejects(cp.save(dest,first,data,signal),/Another checkpoint/);
    await assert.rejects(cp.save(dest,undefined,data,signal),/Git push failed/);
    assert.deepEqual((await cp.history(dest,signal)).map(e=>e.id),[second,first]);
    assert.deepEqual((await cp.load(dest,first,signal)).files,files);
    assert.throws(()=>cp.checkRemote("https://user:password@example.org/a.git"));
    assert.throws(()=>cp.checkRemote("ext::echo nope"));
    await assert.rejects(cp.save(dest,second,{...data,files:new Map([["../unsafe.ts",pending]])},signal),/Unsafe/);
    assert.throws(()=>projectData({...project,tasks:[{}]},()=>true));
    const task=restoreTasks({tasks:[{...project.tasks[0],state:"running",changes:[]}],notes:[]},"owner")[0];
    assert.equal(task.state,"open"); assert.equal(task.assignee,"");
    const draft=new Draft(files);
    draft.stage("src/a.ts",pending);
    assert.notEqual(files.get("src/a.ts").version,pending.version);
    assert.throws(()=>draft.locked("src/a.ts",snapshot("new base")),/Stale/);
    let published=0;
    const edits=draft.changes();
    await assert.rejects(integrate(edits,async()=>snapshot("other"),async()=>published++,signal),/Stale/);
    assert.equal(published,0);
    await integrate(edits,async f=>files.get(f),async()=>published++,signal);
    await integrate(edits,async()=>pending,async()=>published++,signal);
    assert.equal(published,1);
    console.log("PASS: Git history, fresh recovery, Unicode/CRLF, review drafts, stale saves and edits, runtime detection, unsafe paths and retry.");
  } finally {await fs.rm(temp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1});
