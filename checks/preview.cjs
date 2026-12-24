const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const net=require("node:net");
const {spawn}=require("node:child_process");
const Module=require("node:module");
const {snapshot}=require("../dist/syncFiles");
const {EventEmitter,once}=require("node:events");
const events=new EventEmitter(),executions=[],opened=[];
let decide=()=>undefined;
function listen(name,fn) {
  events.on(name,fn);
  return {dispose:()=>events.off(name,fn)};
}
const mock={
  Task:class{constructor(definition,scope,name,source,execution){this.execution=execution}},
  ShellExecution:class{constructor(command,args,options){Object.assign(this,{command,args,options})}},
  TaskPanelKind:{Dedicated:1},TaskRevealKind:{Always:1},
  Uri:{parse:value=>value},env:{openExternal:async url=>opened.push(url)},
  workspace:{isTrusted:true},
  window:{showWarningMessage:async(...args)=>decide(...args),showQuickPick:async()=>"Stop preview"},
  tasks:{
    onDidEndTaskProcess:fn=>listen("process",fn),onDidEndTask:fn=>listen("end",fn),
    async executeTask(task) {
      const {command,args,options}=task.execution;
      assert.equal(command,"npm");
      const child=spawn(command,args,{...options,detached:true,stdio:"ignore",
        env:{...process.env,npm_config_offline:"true",npm_config_audit:"false",npm_config_fund:"false"}});
      const execution={task,terminate(){if(child.exitCode===null && !child.killed)try{process.kill(-child.pid,"SIGTERM")}catch{} }};
      executions.push(execution);
      child.on("exit",exitCode=>{events.emit("process",{execution,exitCode}); events.emit("end",{execution});});
      return execution;
    }
  }
};
const original=Module._load;
Module._load=function(id,...args){return id==="vscode"?mock:original.call(this,id,...args)};
const {Preview}=require("../dist/preview");
Module._load=original;
async function main(){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),"preview-check-"));
  const probe=net.createServer();
  probe.listen(0,"127.0.0.1");await once(probe,"listening");
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const app=path.join(folder,"my app");
  const preview=new Preview({get:()=>undefined,update:async()=>{}});
  try{
    await fs.mkdir(app);
    await fs.writeFile(path.join(app,"package.json"),JSON.stringify({name:"demo",version:"1.0.0",scripts:{start:"node server.js"}}));
    await fs.writeFile(path.join(app,"package-lock.json"),JSON.stringify({name:"demo",version:"1.0.0",lockfileVersion:3,packages:{"":{name:"demo",version:"1.0.0"}}}));
    await fs.writeFile(path.join(app,"server.js"),"require('http').createServer((req,res)=>res.end('demo')).listen("+port+",'127.0.0.1')");
    mock.workspace.workspaceFolders=[{uri:{fsPath:folder}}];
    mock.window.showInputBox=async()=>String(port);
    const sync={projectSync:{ready:true,signal:new AbortController().signal,issues:[]},ready:true,
      list:()=>["my app/package.json","my app/package-lock.json"],
      read:async f=>snapshot(await fs.readFile(path.join(folder,f),"utf8"))};
    await preview.run(sync);assert.equal(executions.length,0);
    decide=(_,opts)=>{assert.match(opts.detail,/npm ci/);return "Install and run"};
    await preview.run(sync);
    assert.equal(executions.length,2);
    assert.deepEqual(opened,["http://localhost:"+port]);
    assert.equal(await (await fetch("http://127.0.0.1:"+port)).text(),"demo");
    await preview.run(sync);
    console.log("PASS: preview cancellation, approved offline npm ci, start in nested folder, browser handoff after readiness and stop.");
  } finally {
    preview.dispose();for(const e of executions)e.terminate();
    await fs.rm(folder,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});
