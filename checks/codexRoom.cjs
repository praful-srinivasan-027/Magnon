// Drive the installed CLI with a loopback-only Responses fixture. No live AI,
// real credentials, user configuration, project files or token usage.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const {once} = require("node:events");
const {randomUUID} = require("node:crypto");
const {runNativeCodex} = require("../dist/nativeCodex");
const {installedCLI} = require("../dist/runner");
const {snapshot} = require("../dist/syncFiles");
const original = Module._load;
Module._load = function(id,...args){return id==="vscode" ? {workspace:{workspaceFolders:[{}],isTrusted:true}} : original.call(this,id,...args);};
const {WriteBroker} = require("../dist/writeBroker");
Module._load = original;

async function main() {
  const cli = await installedCLI("codex");
  if (process.platform!=="darwin" || !cli) throw Error("Install Codex CLI on macOS to run this check.");
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"collab-cli-check-"));
  const files = new Map(), held = new Set(), approvals = [];
  const sync = {
    groupRoom:true, list:()=>[...files.keys()],canSync:()=>true,read:async (file,locked)=>{
      assert(locked && [...held].some(lock=>lock.path===file));
      return snapshot(files.get(file)??null);
    },
    async commit(lock,base,content) {
      assert(held.has(lock));assert.equal(base,snapshot(files.get(lock.path)??null).version);files.set(lock.path,content);
    }
  };
  const locks = {
    async acquire(path){assert.equal(held.size,0);const lock={path};held.add(lock);return lock},
    owns:lock=>held.has(lock),validate:async lock=>assert(held.has(lock)),
    abandon:lock=>held.delete(lock),release:async lock=>held.delete(lock)
  };
  const broker = new WriteBroker(locks,sync,"");
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(40000)]);
  let step=0, lease, failure, catalog;
  const batch=Array.from({length:6},(_,i)=>({path:"src/file"+i+".ts",content:"export const n = "+i+";\n"}));
  const file=batch[0].path;
  const calls=[
    ["create_files",()=>({files:batch}),/synced/],
    ["create_files",()=>({files:[{path:file,content:"overwrite"}]}),/already exists/],
    ["acquire_file_lock",()=>({path:file,read:true}),/export const n = 0/],
    ["write_locked_file",()=>({path:file,lease,find:"n = 0",content:"n = 7",release:true}),/acknowledged/],
    ["create_files",()=>({files:[{path:"declined.ts",content:"decline"},{path:"skipped.ts",content:"later"}]}),/user declined/]
  ];
  const provider = http.createServer(async(req,res)=>{
    try {
      if (!req.url.endsWith("/responses")) {res.writeHead(404);res.end();return;}
      const data=[];
      for await (const part of req) data.push(part);
      const body=JSON.parse(Buffer.concat(data));
      if (body.tools) catalog=body.tools;
      assert.equal(body.reasoning?.effort,"low");
      const result=body.input.filter(entry=>entry.type==="function_call_output").at(-1);
      if (step) {
        const output=JSON.stringify(result?.output);
        const [previous,,expected]=calls[step-1];
        assert.match(output,expected);
        if (/interactive approval is unavailable/i.test(output)) throw Error("Interactive approval is unavailable for "+previous);
        if (previous==="acquire_file_lock") {
          lease=output?.match(/[0-9a-f]{48}/)?.[0];
          assert(lease,"No lease returned");
        } else {
          assert.equal(held.size,0);
          lease=undefined;
        }
      }
      let item;
      if (calls[step]) {
        const [tool,args]=calls[step];
        assert(catalog,"No tools at step "+step+" ("+Object.keys(body).join(", ")+")");
        const entry=catalog.find(t=>t.name?.endsWith(tool)) ||
          catalog.find(t=>t.type==="namespace" && t.tools.some(sub=>sub.name===tool));
        if (!entry) throw Error("Missing tool "+tool+" from "+JSON.stringify(catalog.map(t=>t.name||t.type)));
        item={type:"function_call",name:entry.type==="namespace"?tool:entry.name,
          ...(entry.type==="namespace"?{namespace:entry.name}:{}),call_id:"call_"+step,arguments:JSON.stringify(args())};
      } else {
        item={type:"message",id:"msg_final",role:"assistant",content:[{type:"output_text",text:"Complete."}]};
      }
      const id="resp_"+step++;
      res.writeHead(200,{"content-type":"text/event-stream"});
      for(const event of [
        {type:"response.created",response:{id}},
        {type:"response.output_item.done",item,output_index:0},
        {type:"response.completed",response:{id,status:"completed",output:[item]}}
      ]) res.write("event: "+event.type+"\ndata: "+JSON.stringify(event)+"\n\n");
      res.end();
    } catch (error) {failure=error;res.end();controller.abort();}
  });
  const oldHome=process.env.CODEX_HOME;
  try {
    await broker.start([]);
    provider.listen(0,"127.0.0.1");await once(provider,"listening");
    const exe=path.join(root,"test-cli");
    const overrides=["model_provider=fixture","model_providers.fixture.name=Fixture",
      "model_providers.fixture.base_url="+JSON.stringify("http://127.0.0.1:"+provider.address().port+"/v1"),
      "model_providers.fixture.wire_api=responses","model_providers.fixture.requires_openai_auth=false",
      "analytics.enabled=false"];
    await fs.symlink(cli,path.join(root,"codex"));
    await fs.writeFile(exe,'#!/bin/sh\nexec "${0%/*}/codex" "$@" '+overrides.map(value=>"-c '"+value+"'").join(" ")+"\n",{mode:0o700});
    process.env.CODEX_HOME=root;
    await runNativeCodex(exe,sync,"Create and update test files.",[],"",[],"gpt-5.4",signal,()=>{},mirror=>
      broker.beginManaged(randomUUID(),{
        activity(){},approve:async p=>{approvals.push(p);return p!=="declined.ts"},confirmed:mirror
      },signal),false,true);
    assert.equal(step,calls.length+1);
    assert.deepEqual(approvals,[...batch.map(f=>f.path),file,"declined.ts"]);
    assert.deepEqual([...files],batch.map((f,i)=>[f.path,i?f.content:"export const n = 7;\n"]));
    assert.equal(held.size,0);
    console.log("PASS: six creates in one CLI tool call, targeted edit in two calls, low effort, collision and decline protection, all locks released.");
  } catch(error){throw failure??error}
  finally {
    if (oldHome===undefined) delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;
    broker.dispose();provider.closeAllConnections();provider.close();await fs.rm(root,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1});
