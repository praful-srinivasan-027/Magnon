const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const {runNativeCodex}=require("../dist/nativeCodex");
const {snapshot}=require("../dist/syncFiles");
async function main(){
 if(process.platform!=="darwin"){console.log("SKIP: macOS native runner.");return}
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),"native-check-"));
 try{
  const executable=path.join(temp,"fake-codex");
  await fs.writeFile(executable,`#!/usr/bin/env node
const fs=require("node:fs");
fs.writeFileSync("src.ts","updated");
fs.writeFileSync("new.ts","new file");
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"Done"}}));
`,{mode:0o755});
  const sync={list:()=>["src.ts"],read:async()=>snapshot("original")};
  const result=await runNativeCodex(executable,sync,"Update code",[],"",[],undefined,AbortSignal.timeout(10000),()=>{});
  assert.equal(result.summary,"Done");
  assert.equal(result.bases.get("src.ts").content,"original");
  assert.deepEqual(result.changes.sort((a,b)=>a.path.localeCompare(b.path)),
    [{path:"new.ts",content:"new file"},{path:"src.ts",content:"updated"}]);
  console.log("PASS: native staging, file changes and Codex event parsing.");
 }finally{await fs.rm(temp,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
