import type { Draft } from "./draft";
import { readAttachment, Attachment } from "./attachments";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { chatModels, ChatTask, ModelChoice } from "./harness";

type Turn = {
  id?:string; author?:string; sender?:string; created?:number; remote?:boolean; revision?:number;
  task:string; model:string; steps:string[]; reply:string;
};
type Room = { id?:string; wireId?:string; peer?:string; peerId?:string; peers?:{peerId:string;name:string}[]; ready:boolean; status?:string };

export class RoomChat implements vscode.WebviewViewProvider {
  plan?:(text:string)=>Promise<boolean|undefined>;
  private sharedConnection = "";
  private readonly fragments = new Map<string,{parts:Map<number,string>; count:number; created:number}>();
  private options:ModelChoice[] = [];
  private attachments:Attachment[] = [];
  private attachmentRoom?:string;
  private preferred?:ModelChoice;
  private view?: vscode.WebviewView;
  private readonly active = new Map<string,number>();
  private readonly histories = new Map<string,Turn[]>();

  constructor(private readonly storage:vscode.Memento, private readonly room:()=>Room,
    private readonly run:(task:ChatTask)=>Promise<void>,
    private readonly sendPeer?:(message:Record<string,unknown>,recipient?:string)=>void) {
    this.preferred = storage.get<ModelChoice>("roomChat.model");
  }

  private history(id:string):Turn[] {
    let turns = this.histories.get(id);
    if (!turns) {
      turns = this.storage.get<Turn[]>("roomChat." + id, []);
      for (const turn of turns) {
        turn.id ??= randomUUID();
        turn.created ??= 0;
        turn.revision ??= 0;
        if (!turn.reply) turn.reply = "Session ended.";
      }
      this.histories.set(id,turns);
    }
    return turns;
  }

  refresh():void {
    const room = this.room();
    if (this.attachmentRoom !== room.id) {
      this.attachments = [];
      this.attachmentRoom = room.id;
      this.fragments.clear();
    }
    const connected = room.peers ? room.status === "connected" : room.ready;
    const connection = connected && room.id ? room.id + "/" + (room.peers?.map(peer=>peer.peerId).sort().join(",") ?? room.peerId ?? "") : "";
    if (connection && connection !== this.sharedConnection) {
      this.sharedConnection = connection;
      this.sendPeer?.({type:"chat.history.request", roomId:room.wireId ?? room.id});
      if (!room.peers) for (const turn of this.history(room.id!)) if (!turn.remote) this.publish(room.id!,turn);
    } else if (!connection) this.sharedConnection = "";
    if (!this.view) return;
    void this.view.webview.postMessage({room, attachments:this.attachments.map(a=>a.name), options:this.options, selected:this.preferred, busy:this.active.get(room.id ?? "") ?? 0, turns:room.id ? this.history(room.id) : []});
  }

  private publish(id:string, turn:Turn, recipient?:string):void {
    const room = this.room();
    if (!(room.peers ? room.status === "connected" : room.ready) || room.id !== id || turn.remote) return;
    // Each message stays below the WebRTC data channel size limit.
    const shared = {...turn, steps:turn.steps.slice(-12).map(step=>step.slice(0,300)),
      task:turn.task.slice(0,12000), reply:turn.reply.slice(0,8000)};
    const bytes = Buffer.from(JSON.stringify(shared));
    const size = 12000;
    const count = Math.ceil(bytes.length / size);
    for (let index=0; index<count; index++) {
      this.sendPeer?.({type:"chat.part",roomId:room.wireId ?? id,turnId:turn.id,revision:turn.revision,
        index,count,data:bytes.subarray(index*size,(index+1)*size).toString("base64")},recipient);
    }
  }

  receive(message:Record<string,unknown>,sender?:string):void {
    const room = this.room();
    if (!(room.peers ? room.status === "connected" : room.ready) || !room.id || message.roomId !== (room.wireId ?? room.id)) return;
    if (room.peers && !room.peers.some(peer=>peer.peerId === sender)) return;
    const turns = this.history(room.id);
    if (message.type === "chat.history.request") {
      for (const turn of turns) if (!turn.remote) this.publish(room.id,turn,sender);
      return;
    }
    if (message.type === "chat.part") {
      const {turnId,revision,index,count,data} = message;
      if (typeof turnId !== "string" || !/^[a-f0-9-]{36}$/i.test(turnId) ||
          !Number.isSafeInteger(revision) || typeof index !== "number" || typeof count !== "number" ||
          !Number.isInteger(index) || !Number.isInteger(count) || count < 1 || count > 24 ||
          index < 0 || index >= count || typeof data !== "string" || data.length > 16000) return;
      for (const [key,part] of this.fragments) if (Date.now()-part.created > 30000) this.fragments.delete(key);
      const key = room.id + "/" + (sender ?? "") + "/" + turnId + "/" + revision;
      if (!this.fragments.has(key) && this.fragments.size >= 64) return;
      const part = this.fragments.get(key) ?? {parts:new Map<number,string>(),count,created:Date.now()};
      if (part.count !== count) return;
      part.parts.set(index,data);
      this.fragments.set(key,part);
      if (part.parts.size === count) {
        this.fragments.delete(key);
        try {
          const bytes = Buffer.concat(Array.from({length:count},(_,i)=>Buffer.from(part.parts.get(i)!,"base64")));
          const turn = JSON.parse(bytes.toString("utf8"));
          if (turn.id === turnId && turn.revision === revision) this.receive({type:"chat.turn",roomId:room.wireId ?? room.id,turn},sender);
        } catch { /* Ignore malformed peer data. */ }
      }
      return;
    }
    if (message.type !== "chat.turn" || !message.turn || typeof message.turn !== "object") return;
    const incoming = message.turn as Partial<Turn>;
    if (typeof incoming.id !== "string" || !/^[a-f0-9-]{36}$/i.test(incoming.id) ||
        typeof incoming.task !== "string" || incoming.task.length > 12050 ||
        typeof incoming.model !== "string" || typeof incoming.reply !== "string" ||
        !Array.isArray(incoming.steps) || !incoming.steps.every(step=>typeof step === "string") ||
        !Number.isSafeInteger(incoming.created) || !Number.isSafeInteger(incoming.revision)) return;
    const existing = turns.find(turn=>turn.id === incoming.id);
    if (existing && (!existing.remote || existing.sender !== sender || (existing.revision ?? 0) >= incoming.revision!)) return;
    const turn:Turn = {
      id:incoming.id, sender, author:room.peers?.find(peer=>peer.peerId === sender)?.name ?? room.peer ?? "Collaborator", created:incoming.created,
      revision:incoming.revision, remote:true, task:incoming.task, model:incoming.model.slice(0,120),
      reply:incoming.reply.slice(0,8000), steps:incoming.steps.slice(-12).map(step=>step.slice(0,300))
    };
    if (existing) Object.assign(existing,turn);
    else turns.push(turn);
    turns.sort((a,b)=>(a.created ?? 0)-(b.created ?? 0) || (a.id ?? "").localeCompare(b.id ?? ""));
    if (turns.length > 40) turns.splice(0,turns.length-40);
    void this.storage.update("roomChat."+room.id,turns);
    this.refresh();
  }

  resolveWebviewView(view:vscode.WebviewView):void {
    this.view = view;
    view.webview.options = {enableScripts:true,localResourceRoots:[]};
    view.webview.onDidReceiveMessage(async msg=>{
      if (msg?.action === "ready") {
        this.refresh();
        try { this.options = await chatModels(); }
        catch { this.options = []; }
        this.refresh();
      }
      if (msg?.action === "model") {
        const choice = this.options.find(option => option.key === msg.key);
        if (!choice && msg.key !== "") return;
        this.preferred = choice;
        await this.storage.update("roomChat.model",choice);
        this.refresh();
      }
      if (msg?.action === "attach") {
        const targetRoom = this.room().id;
        if (!targetRoom || !this.room().ready) return;
        const files = await vscode.window.showOpenDialog({canSelectMany:true, canSelectFolders:false,
          filters:{"Images":["png","jpg","jpeg","webp"],"Documents":["pdf","docx","txt","md","csv","json","ts","tsx","js","jsx","py","cpp","c","h","html","css","yaml","yml","xml","sql","log"]}});
        for (const file of files ?? []) {
          if (this.attachments.length >= 4) { void vscode.window.showWarningMessage("Attach up to four files per message."); break; }
          try {
            const attachment = await readAttachment(file.fsPath);
            if (targetRoom !== this.room().id) break;
            this.attachments.push(attachment);
          }
          catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : "Could not read attachment."); }
        }
        this.refresh();
      }
      if (msg?.action === "removeAttachment" && Number.isInteger(msg.index)) {
        this.attachments.splice(msg.index,1); this.refresh();
      }
      if (msg?.action === "plan" && this.plan && typeof msg.text === "string" && msg.room === this.room().id && this.room().ready) {
        try {
          const created = await this.plan(msg.text);
          if (created) {
            void this.view?.webview.postMessage({accepted:msg.text,roomId:msg.room});
            await vscode.commands.executeCommand("agentCollab.project.focus");
          }
        } catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); }
      }
      if (msg?.action === "room") await vscode.commands.executeCommand("agentCollab.showSession");
      if (msg?.action === "send" && typeof msg.text === "string") await this.send(msg.text,msg.room);
    });
    view.onDidDispose(()=>{ if(this.view===view) this.view=undefined; });
    view.webview.html = html(randomUUID());
  }

  get selection() { return this.preferred; }

  async runDraft(text:string,draft:Draft,selection?:ModelChoice) {
    const result = await this.send(text,this.room().id,{draft,selection});
    if (!result) throw new Error("Could not start the team task.");
    return result;
  }

  private async send(value:string, id:unknown, team?:{draft:Draft;selection?:ModelChoice}) {
    const room = this.room();
    const text = value.trim() || (this.attachments.length ? "Review the attached files." : "");
    if (!room.ready || !room.id || room.id !== id || (!room.peers && this.active.has(room.id)) || !text || text.length>12000) {
      void this.view?.webview.postMessage({rejected:true,reason:!room.ready
        ? "Connect both laptops and wait for workspace synchronization."
        : "Message could not be sent. Check the room and try again."});
      this.refresh(); return;
    }
    const key = room.id;
    const turns = this.history(key);
    const history = team ? [] : turns.slice(-6).map(t=>({task:t.task.slice(0,1800),reply:t.reply.slice(0,1800)}));
    const selection = team ? team.selection : this.preferred;
    const attachments = team ? [] : this.attachments.splice(0);
    const turn:Turn = {id:randomUUID(), author:"You", created:Date.now(), revision:1, task:text + (attachments.length ? "\nAttachments: " + attachments.map(a=>a.name).join(", ") : ""),model:selection?.label ?? "Selecting default model",steps:[],reply:""};
    this.active.set(key,(this.active.get(key) ?? 0)+1);
    turns.push(turn);
    this.publish(key,turn);
    let lastShared = 0;
    const changed = (timerOnly=false) => {
      turn.revision = (turn.revision ?? 0) + 1;
      // Send real activity immediately. A ticking timer alone doesn't need
      // to retransmit the prompt and recent history every five seconds.
      if (!timerOnly || Date.now()-lastShared>=30000) {
        this.publish(key,turn);
        lastShared = Date.now();
      }
      this.refresh();
    };
    if (turns.length>40) turns.shift();
    this.refresh();
    if (!team) void this.view?.webview.postMessage({accepted:value,roomId:key});
    try {
      await this.storage.update("roomChat."+key,turns);
      if (this.room().id !== key || !this.room().ready) throw new Error("Room disconnected before sending.");
      await this.run({
        text, history, selection, attachments,draft:team?.draft,
        model:name=>{turn.model=name;changed();},
        activity:message=>{
          const timer = /^(Last update \d+s ago|Planning batch \d+ · \d+s elapsed)/;
          if (timer.test(turn.steps.at(-1) ?? "")) turn.steps.pop();
          turn.steps.push(message.slice(0,800));
          if(turn.steps.length>60) turn.steps.shift();
          changed(timer.test(message));
        },
        reply:message=>{turn.reply=message;changed();}
      });
      if (!turn.reply) turn.reply="Task ended.";
      if (team) {
        const summary = turn.reply;
        turn.reply = "Draft · pending review\n"+summary;
        return {summary,model:turn.model};
      }
    } catch (error) {
      turn.reply = error instanceof Error ? error.message : String(error);
      if (team) throw error;
    } finally {
      const remaining = (this.active.get(key) ?? 1)-1;
      if (remaining) this.active.set(key,remaining);
      else this.active.delete(key);
      changed();
      await this.storage.update("roomChat."+key,turns);
    }
  }
}

function html(nonce:string):string {
  return `<!doctype html><html><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
  <style nonce="${nonce}">
  *{box-sizing:border-box}body{margin:0;padding:12px;height:100vh;display:flex;flex-direction:column;gap:10px;font:var(--vscode-font-size) var(--vscode-font-family);color:var(--vscode-foreground)}
  header,footer{display:flex;align-items:center;justify-content:space-between;gap:8px}
  main{overflow:auto;flex:1;min-height:0}article{margin-bottom:20px}p,pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5}pre{font:inherit}
  .prompt{background:var(--vscode-textBlockQuote-background);padding:10px 12px;border-radius:8px;margin-left:15px}
  small,summary,#empty{color:var(--vscode-descriptionForeground)}summary,button{cursor:pointer}details{margin:8px 0}details div{padding:3px 0}
  textarea{width:100%;resize:vertical;min-height:64px;max-height:35vh;padding:9px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));font:inherit}
  select{min-width:0;max-width:78%;font:inherit;color:var(--vscode-dropdown-foreground);background:var(--vscode-dropdown-background);border:1px solid var(--vscode-dropdown-border);padding:4px}
  button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:5px 10px;border-radius:3px}button:disabled{opacity:.55}
  </style></head><body><header><strong id="state"></strong><button id="room">Room controls</button></header>
  <main id="thread" aria-label="Conversation"></main><textarea id="draft" maxlength="12000" aria-label="Message the room agent" placeholder="Ask about the workspace or describe a change"></textarea>
  <div id="attachments"></div><small id="notice" role="status"></small><footer><button id="attach" aria-label="Attach files">＋</button><select id="model" aria-label="Model for the next message"><option value="">Automatic</option></select><button id="plan" hidden title="Create team tasks. First line is the goal, following lines are tasks.">Plan</button><button id="send">Send</button></footer>
  <script nonce="${nonce}">
  const api=acquireVsCodeApi(), el=id=>document.getElementById(id), draft=el('draft'), thread=el('thread');
  let roomId,ready=false,busy=0,group=false,pending=false,menuSignature='';const opened=new Set();
  let sendTimer;
  function node(tag,text,cls){const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n}
  let attachmentCount=0;
  function controls(){
    el('attach').disabled=!ready;
    el('plan').hidden=!group;
    el('plan').disabled=!ready||pending||!draft.value.trim()||!!attachmentCount;
    el('send').disabled=!ready||(!group&&busy>0)||pending||(!draft.value.trim()&&!attachmentCount);
    el('notice').textContent=pending?'Sending…':busy?busy+(busy===1?' agent is working.':' agents are working.'):!ready?'Host or join a room and wait for workspace sync.':'';
  }
  function clearPending(){pending=false;clearTimeout(sendTimer);controls()}
  el('attach').onclick=()=>api.postMessage({action:'attach'});
  el('model').onchange=()=>api.postMessage({action:'model',key:el('model').value});
  draft.oninput=()=>{api.setState({roomId,draft:draft.value});controls()};
  el('room').onclick=()=>api.postMessage({action:'room'});
  el('plan').onclick=()=>api.postMessage({action:'plan',text:draft.value,room:roomId});
  el('send').onclick=()=>{
    if(el('send').disabled)return;
    pending=true;controls();
    sendTimer=setTimeout(()=>{clearPending();el('notice').textContent='No response from the extension. Try sending again.'},10000);
    api.postMessage({action:'send',text:draft.value,room:roomId});
  };
  draft.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();el('send').click()}};
  window.addEventListener('message',({data})=>{
    if(data.rejected){clearPending();el('notice').textContent=data.reason;return}
    if(data.accepted!==undefined){clearPending();if(roomId===data.roomId&&draft.value===data.accepted){draft.value='';draft.oninput()}return}
    const follow=thread.scrollHeight-thread.clientHeight-thread.scrollTop<40;
    if(roomId!==data.room.id){roomId=data.room.id;opened.clear();const saved=api.getState();draft.value=saved?.roomId===roomId?saved?.draft||'':''}
    attachmentCount=(data.attachments||[]).length;
    const attachments=el('attachments');attachments.replaceChildren();
    for(const [index,name] of (data.attachments||[]).entries()){
      const chip=node('button',name+' ×');chip.title='Remove attachment';
      chip.onclick=()=>api.postMessage({action:'removeAttachment',index});attachments.append(chip);
    }
    ready=data.room.ready;busy=data.busy;group=!!data.room.peers;
    draft.placeholder=group?'Send a prompt, or Plan with a goal on line 1 and a task per line':'Ask about the workspace or describe a change';
    el('state').textContent=ready?'Connected · '+(data.room.peers?(data.room.peers.length+1)+'/15 members':data.room.peer||'Room'):roomId?'Preparing room':'Offline';
    thread.replaceChildren();
    if(!data.turns.length)thread.append(node('p',ready?'Send a message to start a managed task.':'Host or join a room to start chatting.'));
    for(const [index,t] of data.turns.entries()){
      const a=node('article','');a.append(node('p',t.task,'prompt'),node('small',(t.remote?(t.author||'Collaborator'):'You')+' · '+t.model));
      if(t.steps.length){const d=node('details','');d.open=opened.has(index);d.append(node('summary',t.reply?'Activity ('+t.steps.length+')':t.steps[t.steps.length-1]));
        for(const step of t.steps)d.append(node('div',step));d.ontoggle=()=>{if(d.isConnected){if(d.open)opened.add(index);else opened.delete(index)}};a.append(d)}
      if(t.reply)a.append(node('pre',t.reply));thread.append(a)
    }
    const signature=JSON.stringify([data.options,data.selected]);
    if(menuSignature!==signature){
      const menu=el('model');menu.replaceChildren(new Option('Automatic',''));
      for(const option of data.options)menu.add(new Option(option.label,option.key));
      if(data.selected&&!data.options.some(o=>o.key===data.selected.key))menu.add(new Option(data.selected.label,data.selected.key));
      menu.value=data.selected?.key||'';menuSignature=signature;
    }
    controls();if(follow)thread.scrollTop=thread.scrollHeight;
  });api.postMessage({action:'ready'});
  </script></body></html>`;
}
