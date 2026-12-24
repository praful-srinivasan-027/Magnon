const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs/promises");
const path = require("node:path");
let temp;
const runner = require("../dist/runner");
runner.installedCLI = async name=>name==="codex" ? "/mock/codex" : undefined;
const requests=[], models=[];
const receivedAttachments=[];
runner.codexModels=async()=>[{id:"test-model",name:"Test model",priority:1}];
runner.isolated = async (name,exe,root,prompt,signal,model)=>{
  assert.equal(name,"codex"); models.push(model);
  requests.push(prompt);
  return JSON.stringify({changes:[],summary:"Finished the room task."});
};
const native=require("../dist/nativeCodex");
native.runNativeCodex=async (exe,sync,task,history,handoffs,attachments,model)=>{
  receivedAttachments.push(attachments);
  assert.equal(exe,"/mock/codex");models.push(model);
  requests.push(JSON.stringify({task,history}));
  return {changes:[],summary:"Finished the room task.",bases:new Map()};
};
const original=Module._load;
const vscode={workspace:{isTrusted:true,name:"test",workspaceFolders:[{uri:{fsPath:"/mock"}}]},
  extensions:{getExtension(){}}, ProgressLocation:{Notification:1},
  window:{withProgress:async (_,fn)=>fn({report(){}},{onCancellationRequested:()=>({dispose(){}})}),
    showOpenDialog:async()=>[{fsPath:path.join(temp,"fixture.pdf")}],
    showErrorMessage:message=>{throw Error(message)},showInformationMessage(){}}};
Module._load=function(id,...args){return id==="vscode"?vscode:original.call(this,id,...args)};
const {RoomChat}=require("../dist/roomChat"),{runManaged}=require("../dist/harness");
Module._load=original;
const db=new Map(),storage={get:(k,d)=>structuredClone(db.get(k)??d),update:async(k,v)=>db.set(k,structuredClone(v))};
const room={id:"one",ready:true};
const sync={ready:true,list:()=>[]};
const broker={signal:new AbortController().signal,memory:async()=>""};
async function main(){
  let receive,last;
  const view={onDidDispose(){},webview:{postMessage(state){if(state.turns)last=structuredClone(state)},onDidReceiveMessage(f){receive=f}}};
  function attach(){new RoomChat(storage,()=>room,t=>runManaged(sync,broker,{appendLine(){}},t)).resolveWebviewView(view)}
  attach();
  new (require("node:vm").Script)(view.webview.html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1]);
  await receive({action:"send",room:"one",text:"Create a counter"});
  assert.equal(last.turns[0].model,"Codex · CLI default");
  assert.ok(last.turns[0].steps.some(s=>s.includes("Planning batch")));
  attach();await receive({action:"ready"});
  assert.equal(last.turns[0].reply,"Finished the room task.");
  await receive({action:"send",room:"one",text:"Add a test for it"});
  assert.ok(requests[1].includes("Create a counter"));
  assert.deepEqual(models,[undefined,undefined]);
  const option=last.options.find(o=>o.modelId==="test-model");
  assert.ok(option);
  await receive({action:"model",key:option.key});
  attach();await receive({action:"ready"});
  assert.equal(last.selected.key,option.key);
  await receive({action:"send",room:"one",text:"Use the selected model"});
  assert.equal(models.at(-1),"test-model");
  assert.equal(last.turns.at(-1).model,"Codex · Test model");
  await receive({action:"model",key:""});
  await receive({action:"send",room:"one",text:"Use automatic again"});
  assert.equal(models.at(-1),undefined);
  temp = await fs.mkdtemp(path.join(require("node:os").tmpdir(),"collab-fixture-"));
  await fs.writeFile(path.join(temp,"fixture.pdf"),require("./pdfFixture.cjs")());
  await receive({action:"attach"});
  await receive({action:"send",room:"one",text:""});
  assert.equal(last.turns.at(-1).reply,"Finished the room task.");
  assert.equal(receivedAttachments.at(-1)[0].extension,".pdf");
  assert.ok(receivedAttachments.at(-1)[0].document.length>0);
  assert.match(receivedAttachments.at(-1)[0].text,/Room attachment test/);
  room.id="two";await receive({action:"ready"});
  assert.deepEqual(last.turns,[]);
  console.log("PASS: sidebar send, automatic Codex selection, live activity, persisted history and isolated follow-up context.");
}
main().finally(()=>temp && fs.rm(temp,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1});
