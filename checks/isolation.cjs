const {spawnSync}=require("node:child_process");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const assert=require("node:assert/strict");
const {macProfile}=require("../dist/runner");
const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"collab-isolation-")));
try {
  const project=path.join(temp,"project"), scratch=path.join(temp,"scratch");
  fs.mkdirSync(project); fs.mkdirSync(scratch);
  const victim=path.join(project,"locked.ts");
  fs.writeFileSync(victim,"original");
  fs.symlinkSync(victim,path.join(scratch,"link"));
  const params={PROJECT:project,SCRATCH:scratch,CLI:process.execPath,NODE:process.execPath,
    CODEXCONFIG:victim,CLAUDECONFIG:victim,GEMINICONFIG:victim,AGYCONFIG:victim};
  const script=`
    const fs = require('node:fs');
    const victim=process.argv[1];
    fs.writeFileSync("proof","scratch writable");
    for(const op of [()=>fs.writeFileSync(victim,'bad'),()=>fs.writeFileSync('link','bad'),
      ()=>fs.appendFileSync(victim,'bad'),()=>fs.unlinkSync(victim),()=>fs.renameSync('proof',victim),
      ()=>fs.writeFileSync(victim+'.ts','bad'),()=>fs.readFileSync(victim),
      ()=>require('node:child_process').execFileSync('/bin/sh',['-c','true'])]){
      try { op(); process.exit(10); } catch(e){ if(!['EACCES','EPERM'].includes(e.code)) throw e; }
    }`;
  for (const agy of [false,true]) {
  const profile=macProfile(agy);
  params.AGYSTATE=scratch;
  const r=spawnSync("/usr/bin/sandbox-exec",[...Object.entries(params).flatMap(([k,v])=>["-D",k+"="+v]),
    "-p",profile,process.execPath,"-e",script,victim],{cwd:scratch,encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  assert.equal(fs.readFileSync(victim,"utf8"),"original");
  assert.deepEqual(fs.readdirSync(project),["locked.ts"]);
  console.log(agy?"Antigravity":"Codex","sandbox denied direct write, append, symlink, delete, rename, create, read and shell execution.");
  }
} finally { fs.rmSync(temp,{recursive:true,force:true}); }
