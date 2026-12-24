// Start two independent extension hosts using one local Worker and a private
// bare Git repository. Ordinary VS Code user settings and checkouts stay intact.
const {execFileSync}=require("node:child_process");
const fs=require("node:fs/promises");
const path=require("node:path");
const os=require("node:os");
const {setTimeout:delay}=require("node:timers/promises");
const root=path.resolve(__dirname,"..");
const code=process.env.CODE_BIN || (process.platform==="darwin" ? "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" : "code");
const base="http://127.0.0.1:8876";
async function main(){
  const smoke=process.argv.includes("--smoke");
  const net=require("node:net");
  const probe=net.createServer();
  await new Promise((resolve,reject)=>probe.once("error",reject).listen(8876,"127.0.0.1",resolve));
  await new Promise(resolve=>probe.close(resolve));
  const demo=await fs.mkdtemp(path.join(os.tmpdir(),"agent-project-demo-"));
  const remote=path.join(demo,"checkpoints.git");
  execFileSync("git",["init","-q","--bare",remote]);
  console.log("Demo folders and Git checkpoint repository:",demo);
  process.env.WRANGLER_SEND_METRICS="false";
  const {unstable_dev}=require("wrangler");
  const worker=await unstable_dev(path.join(root,"signaling-worker/src/index.ts"),{
    config:path.join(root,"signaling-worker/wrangler.toml"),ip:"127.0.0.1",port:8876,local:true,
    persistTo:path.join(demo,"worker"),logLevel:"warn",experimental:{watch:false,disableDevRegistry:true}
  });
  try{
    if(!(await worker.fetch("/health")).ok)throw Error("The local Worker failed its health check.");
    for(const name of ["Alice","Bob"]){
      const folder=path.join(demo,name),profile=path.join(demo,name+"-profile");
      await fs.mkdir(folder);
      execFileSync("git",["init","-q",folder]);
      execFileSync("git",["-C",folder,"remote","add","origin",remote]);
      await fs.mkdir(path.join(profile,"User"),{recursive:true});
      await fs.writeFile(path.join(profile,"User","settings.json"),JSON.stringify({
        "agentCollab.signalingUrl":base.replace("http:","ws:"),"agentCollab.peerName":name,
        "workbench.startupEditor":"none","telemetry.telemetryLevel":"off"
      }));
      if(name==="Alice"){
        await fs.writeFile(path.join(folder,"README.md"),"# Demo project\n");
        await fs.writeFile(path.join(folder,"package.json"),JSON.stringify({name:"demo",private:true,scripts:{start:"node server.js --port 43127"}},null,2));
        await fs.writeFile(path.join(folder,"server.js"),"require('node:http').createServer((req,res)=>res.end('Hello from the room')).listen(Number(process.argv[3]),'localhost');\n");
      }
      execFileSync(code,["--user-data-dir="+profile,"--extensions-dir="+path.join(profile,"extensions"),
        "--disable-workspace-trust",
        ...(smoke ? ["--extensionTestsPath="+path.join(root,"checks/demoHost.cjs")] : []),
        "--extensionDevelopmentPath="+root,"--skip-welcome","--skip-release-notes",folder],{stdio:"inherit"});
      if(smoke) {
        const marker=path.join(profile,"test-passed");
        for(let i=0;i<120;i++) {
          if(await fs.access(marker).then(()=>true,()=>false))break;
          await delay(500);
        }
        await fs.access(marker);
      }
    }
    if(smoke) {
      console.log("PASS: local demo coordinator and both VS Code profiles.");
      return;
    }
    console.log("Host a room in Alice, then join in Bob. Keep this terminal running. Ctrl+C stops the coordinator.");
    await new Promise(resolve=>{
      process.once("SIGINT",resolve);
      process.once("SIGTERM",resolve);
    });
  } finally {await worker.stop();}
}
main().catch(error=>{console.error(error.message);process.exitCode=1});
