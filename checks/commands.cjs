const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const original = Module._load;
let root;
const vscode = {
  workspace:{get workspaceFolders(){return [{uri:{fsPath:root}}]}},
  window:{showWarningMessage:async()=> "Run command"}
};
Module._load=function(id,...args){return id==="vscode" ? vscode : original.call(this,id,...args)};
const {runWorkspaceCommand}=require("../dist/commandRunner");
Module._load=original;
async function main(){
  if(process.platform!=="darwin"){console.log("SKIP: macOS sandbox required.");return}
  root=await fs.mkdtemp(path.join(os.tmpdir(),"command-check-"));
  try{
    await fs.writeFile(path.join(root,"example.ts"),"export const value = 1;");
    const sync={list:()=>["example.ts"],read:async()=>({content:"export const value = 1;"})};
    const signal=AbortSignal.timeout(20000);
    const result=JSON.parse(await runWorkspaceCommand("cat example.ts; echo changed > example.ts; cat example.ts",sync,signal));
    assert.equal(result.exitCode,0,result.output);
    assert.match(result.output,/export const value/);
    assert.match(result.output,/changed/);
    const escaped=JSON.parse(await runWorkspaceCommand("echo bad > '"+path.join(root,"example.ts")+"'",sync,signal));
    assert.notEqual(escaped.exitCode,0);
    assert.equal(await fs.readFile(path.join(root,"example.ts"),"utf8"),"export const value = 1;");
    console.log("PASS: approved commands run in a copy and cannot modify the live workspace.");
  }finally{await fs.rm(root,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
