const assert = require("node:assert/strict");
const Module = require("node:module");
const original = Module._load;
const events = [], contents = new Map();
let turns = 0, active = 0, peak = 0;
const model = {name:"Test model",vendor:"test",async sendRequest() {
  turns++;
  if (turns === 2) assert.equal(contents.size,0);
  if (turns === 3) assert.equal(contents.get("first.ts"),"export const first = 1;");
  const response = turns === 1
    ? {changes:[{path:".env",content:"private"}],done:false}
    : turns === 2
    ? {changes:[{path:"first.ts",content:"export const first = 1;"},{path:"second.ts",content:"export const second = 2;"},{path:".gitignore",content:"node_modules/"}],done:false}
    : {changes:[{path:"third.ts",content:"export const third = 3;"}],done:true,summary:"Finished"};
  return {text:(async function*(){yield JSON.stringify(response)})()};
}};
const token = {onCancellationRequested:()=>({dispose(){}})};
const vscode = {
  extensions:{getExtension:()=>undefined}, lm:{selectChatModels:async()=>[model]},
  LanguageModelChatMessage:{User:s=>s}, ProgressLocation:{Notification:1},
  Uri:{joinPath:(_, ...parts)=>parts.join("/")},
  workspace:{isTrusted:true,name:"test",workspaceFolders:[{uri:{fsPath:"/test"}}],
    openTextDocument:async uri=>{events.push("open "+uri);return uri}},
  window:{
    showQuickPick:async items=>items.find(i=>i.label==="Test model"),
    showInputBox:async()=>"Create two files",
    withProgress:async(_,run)=>run({report:({message})=>events.push(message)},token),
    showInformationMessage:async()=> "Allow managed edits this session",
    showTextDocument:async doc=>events.push("preview "+doc)
  }
};
Module._load=function(id,...args){return id==="vscode"?vscode:original.call(this,id,...args)};
const {runManaged}=require("../dist/harness");
const {snapshot}=require("../dist/syncFiles");
Module._load=original;
const sync={ready:true,list:()=>[...contents.keys()],canSync:()=>true,read:async file=>snapshot(contents.get(file)??null)};
const broker={signal:new AbortController().signal,memory:async()=>"",edit:async(_,file,base,content)=>{
  active++; peak=Math.max(peak,active);
  await new Promise(r=>setTimeout(r,10));
  contents.set(file,content); active--;
}};
const log={show:()=>events.push("show output"),appendLine:line=>events.push(line)};
runManaged(sync,broker,log).then(()=>{
  assert.equal(turns,3);
  assert.ok(peak>=2);
  assert.ok(events.some(e=>e.includes("Rejected .env")));
  assert.equal(contents.size,4);
  assert.ok(events.some(e=>e.includes("Planning batch 3")));
  assert.ok(events.some(e=>e.includes("Synced first.ts")));
  assert.ok(events.includes("preview first.ts"));
  assert.ok(events.includes("preview second.ts"));
  assert.ok(events.includes("show output"));
  console.log("PASS: Incremental batches, visible progress, file previews and sync confirmations.");
}).catch(e=>{console.error(e);process.exitCode=1});
