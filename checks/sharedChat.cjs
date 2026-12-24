const assert = require("node:assert/strict");
const Module = require("node:module");
const original = Module._load;
Module._load = function(id,...args){return id==="vscode" ? {} : original.call(this,id,...args)};
const {RoomChat}=require("../dist/roomChat");
Module._load=original;
const queue=[];
function peer(name){
  const db=new Map();
  const room={id:"room",peerId:name==="A"?"B":"A",peer:name==="A"?"Bob":"Alice",ready:true};
  const storage={get:(k,d)=>structuredClone(db.get(k)??d),update:async(k,v)=>db.set(k,structuredClone(v))};
  let last,receive;
  const chat=new RoomChat(storage,()=>room,async task=>{task.activity("Editing");task.reply("Done "+name)},
    message=>queue.push({target:name==="A"?"B":"A",message}));
  const view={onDidDispose(){},webview:{postMessage(m){if(m.turns)last=m.turns},onDidReceiveMessage(fn){receive=fn}}};
  chat.resolveWebviewView(view);
  return {chat,room,storage,send:text=>receive({action:"send",room:"room",text}),turns:()=>last};
}
async function main(){
  const peers={A:peer("A"),B:peer("B")};
  function flush(){
    let n=0;
    while(queue.length){assert.ok(++n<1000);const {target,message}=queue.shift();peers[target].chat.receive(message)}
  }
  peers.A.chat.refresh();flush();peers.B.chat.refresh();flush();
  await peers.A.send("Hello from Alice");flush();
  await peers.B.send("Hello from Bob");flush();
  assert.equal(peers.A.turns().length,2);
  assert.equal(peers.B.turns().length,2);
  assert.ok(peers.A.turns().some(t=>t.remote&&t.reply==="Done B"));
  assert.ok(peers.B.turns().some(t=>t.remote&&t.reply==="Done A"));
  await peers.A.send("🌍".repeat(5000));flush();
  assert.equal(peers.B.turns().at(-1).task,"🌍".repeat(5000));
  peers.B.room.ready=false;peers.B.chat.refresh();
  await peers.A.send("While Bob is away");queue.length=0;
  peers.B.room.ready=true;peers.B.chat.refresh();flush();
  assert.ok(peers.B.turns().some(t=>t.task==="While Bob is away"));
  peers.A.chat.receive({type:"chat.turn",roomId:"other",turn:{id:"invalid"}});
  assert.equal(peers.A.turns().length,4);
  peers.A.room.wireId="room";
  peers.A.room.id="coordinator-2/room";
  peers.A.chat.refresh();
  assert.deepEqual(peers.A.turns(),[]);
  assert.equal(queue.at(-1).message.roomId,"room");
  console.log("PASS: bidirectional chat, live activity, Unicode fragmentation and reconnect replay.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
