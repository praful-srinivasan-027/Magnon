const assert = require("node:assert/strict");
const { parseCodexModels, codexModels, installedCLI } = require("../dist/runner");
async function main() {
  const models = parseCodexModels(JSON.stringify({models:[
    {slug:"second",display_name:"Second",visibility:"list",priority:2},
    {slug:"first",visibility:"list",priority:1},
    {slug:"hidden",visibility:"hide"},
    {slug:"--bad",visibility:"list"},
    {slug:"first",visibility:"list"}
  ]}));
  assert.deepEqual(models.map(m=>m.id),["first","second"]);
  assert.throws(()=>parseCodexModels("{}"));
  const exe = await installedCLI("codex");
  if (exe) {
    const catalog = await codexModels(exe);
    assert.ok(catalog.length > 0, "Installed Codex catalog unavailable");
    console.log("PASS: Codex catalog loaded locally with",catalog.length,"models.");
  } else console.log("PASS: Catalog parsing; Codex CLI not installed.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
