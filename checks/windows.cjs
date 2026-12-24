// Portable checks of the Windows discovery logic and CLI protocol.
const assert = require("node:assert/strict");
const {windowsAgyPaths,agyResponse,agySettings} = require("../dist/runner");
const local=String.raw`C:\Users\Dev User\AppData\Local`;
const home=String.raw`C:\Users\Dev User`;
const other=String.raw`D:\Tools With Spaces`;
const paths=windowsAgyPaths(local,home,'".;";"'+other+'";relative;\\\\server\\share;'+other);
assert.deepEqual(paths,[
  local+"\\agy\\bin\\agy.exe",home+"\\.gemini\\bin\\agy.exe",other+"\\agy.exe"
]);
const init=JSON.stringify({event:"init",init:{permission_mode:"strict"}});
const done=JSON.stringify({event:"result",result:{status:"SUCCESS",response:"test\r\n"}});
assert.equal(agyResponse(init+"\r\n"+done+"\r\n"),"test");
assert.throws(()=>agyResponse(done),/strict/);
assert.throws(()=>agyResponse(init.replace("strict","auto")+"\r\n"+done),/strict/);
assert.throws(()=>agyResponse(init+"\n"+done.replace("SUCCESS","FAILED")),/completed/);
for (const action of ["read_file","write_file","command","mcp"]) assert.ok(agySettings.permissions.deny.includes(action+"(*)"));
console.log("PASS: Windows install discovery, spaces, network/relative path filtering, CRLF stream and permission checks.");
