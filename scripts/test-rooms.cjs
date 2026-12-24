// Run an isolated, non-deploying coordinator. Never send test fixtures to the
// configured public service or start a real model from CI.
process.env.WRANGLER_SEND_METRICS = "false";
const {unstable_dev} = require("wrangler");
const {execFile} = require("node:child_process");
const {promisify} = require("node:util");
const assert = require("node:assert/strict");
const path = require("node:path");
const base = "http://127.0.0.1:8876";

async function run(test, options={}) {
  const child = promisify(execFile)(process.execPath,[path.join("checks",test+".cjs")],{
    env:{...process.env,GROUP_TEST_URL:base,GROUP_TEST_ALL_BROWSER:"0",GROUP_TEST_PROJECT:"0",...options},
    timeout:180000
  });
  child.child.stdout.pipe(process.stdout);
  child.child.stderr.pipe(process.stderr);
  await child;
}

async function main() {
  const worker = await unstable_dev("signaling-worker/src/index.ts",{
    config:"signaling-worker/wrangler.toml",port:8876,ip:"127.0.0.1",local:true,persist:false,
    logLevel:"warn",experimental:{watch:false,disableDevRegistry:true}
  });
  try {
    assert.equal(worker.port,8876);
    assert.equal((await (await worker.fetch("/health")).json()).projects,true);
    if (process.env.GROUP_TEST_PERF==="1") {
      await run("groupRoom");
      return;
    }
    await run("groupRoom",{GROUP_TEST_PROJECT:"1"});
    await run("groupRoom",{GROUP_TEST_ALL_BROWSER:"1"});
    await run("groupCapacity");
    await run("preview");
  } finally { await worker.stop(); }
}
main().catch(error=>{console.error(error);process.exitCode=1});
