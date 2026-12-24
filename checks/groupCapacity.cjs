// Local-only capacity regression. Use a fresh Wrangler coordinator on port 8876.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { WebSocket } = require("ws");

const base = "http://127.0.0.1:8876";
const rooms = 8, size = 15;
const timeout = AbortSignal.timeout(60000);
const sockets = [];
const network = Buffer.from(randomUUID().replaceAll("-","").slice(0,4),"hex").join(".");

async function post(resource, body, extraHeaders) {
  const response = await fetch(base+resource, {method:"POST",headers:{"content-type":"application/json",...extraHeaders},
    body:JSON.stringify(body),signal:timeout});
  const result = await response.json();
  assert.equal(response.status,200,JSON.stringify(result));
  return result;
}

async function connect(roomId,member) {
  const url = new URL("/ws/"+roomId,base.replace("http:","ws:"));
  url.search = new URLSearchParams({mode:"group",peer_id:member.peerId,token:member.token});
  const socket = new WebSocket(url);
  sockets.push(socket);
  const joined = await new Promise((resolve,reject)=>{
    socket.once("error",reject);
    socket.once("message",message=>resolve(JSON.parse(message)));
  });
  assert.equal(joined.type,"group.joined");
}

async function prepare(index) {
  const info = await post("/rooms?mode=group",{},{"CF-Connecting-IP":"127."+network+"."+(index+20)});
  const owner = {peerId:info.hostPeerId,token:info.hostToken};
  const guests = await Promise.all(Array.from({length:size-1},(_,i)=>
    post("/rooms/"+info.roomId+"/members?token="+encodeURIComponent(info.guestToken),{name:"Guest "+(i+1)})));
  const members = [owner,...guests];
  await Promise.all(members.map(member=>connect(info.roomId,member)));
  const workspace = "/rooms/"+info.roomId+"/workspace?token="+encodeURIComponent(owner.token);
  assert.equal((await post(workspace,{action:"members"})).members.filter(member=>member.online).length,size);
  return {roomId:info.roomId,members};
}

function lock(room,member,body) {
  return post("/rooms/"+room.roomId+"/locks?token="+encodeURIComponent(member.token),{ownerId:member.peerId,path:"shared.ts",...body});
}

async function main() {
  const setup = await Promise.all(Array.from({length:rooms},(_,i)=>prepare(i)));
  assert.equal(new Set(setup.map(room=>room.roomId)).size,rooms);
  const holdings = await Promise.all(setup.map(room=>lock(room,room.members[0],{action:"acquire",requestId:randomUUID()})));
  assert.ok(holdings.every(result=>result.status==="acquired"));
  const queued = await Promise.all(setup.map(async (room,i)=>{
    const requestId = randomUUID(), member = room.members[1];
    const response = await lock(room,member,{action:"acquire",requestId});
    assert.equal(response.status,"waiting");
    assert.equal(response.lock.ownerId,room.members[0].peerId);
    assert.equal(response.lock.fencingToken,holdings[i].lock.fencingToken);
    return requestId;
  }));
  await Promise.all(setup.map(async (room,i)=>{
    const result = await lock(room,room.members[0],{action:"release",fencingToken:holdings[i].lock.fencingToken});
    assert.equal(result.status,"released");
    const next = await lock(room,room.members[1],{action:"poll",requestId:queued[i]});
    assert.equal(next.status,"acquired");
    assert.ok(next.lock.fencingToken>holdings[i].lock.fencingToken);
    await lock(room,room.members[1],{action:"release",fencingToken:next.lock.fencingToken});
  }));
  console.log("PASS: "+rooms+" concurrent rooms and "+(rooms*size)+" authenticated sockets. Each room dispatched an independent same-path lock queue.");
}

const deadline = setTimeout(()=>{for(const socket of sockets) socket.terminate();},60000);
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  clearTimeout(deadline);
  for(const socket of sockets) socket.terminate();
});
