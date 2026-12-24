import { parseServerUrl } from "./coordinator";
import type { Checkpoint } from "./checkpoints";
import { randomBytes, randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { compactInvite, expandInviteCode, DEFAULT_SIGNAL_SERVER } from "./inviteCode";
import { groupTransport } from "./groupTransport";

export type SessionStatus = "idle" | "connecting" | "waiting" | "connected" | "error";

export type RoomPeer = {peerId:string; name:string; role:"host" | "guest"};

export interface SessionSnapshot {
  status: SessionStatus;
  localPeerId: string;
  role?: "host" | "guest";
  roomId?: string;
  remotePeerId?: string;
  group?: boolean;
  peers?: RoomPeer[];
  localPeerName: string;
  remotePeerName?: string;
  invite?: string;
  detail?: string;
}

export interface IceServerSetting {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface Invite {
  server: string;
  roomId: string;
  token: string;
  group?: boolean;
}

type SnapshotListener = (snapshot: SessionSnapshot) => void;

export class CollaborationSession {
  restore?:Checkpoint;
  private panel?: vscode.WebviewPanel;
  private currentServerUrl?: string;
  private currentRoomToken?: string;
  private snapshot: SessionSnapshot;
  private readonly dataListeners = new Set<(message: Record<string, unknown>, senderId: string) => void>();
  localPeerId: string;

  constructor(
    private readonly localPeerName: string,
    private readonly onChange: SnapshotListener,
    private readonly secrets?: vscode.SecretStorage
  ) {
    this.localPeerId = randomUUID();
    this.snapshot = { status: "idle", localPeerName, localPeerId: this.localPeerId };
  }

  get state(): SessionSnapshot {
    return this.snapshot;
  }

  get signalingUrl(): string | undefined {
    return this.currentServerUrl;
  }

  get roomCapability(): string | undefined {
    return this.currentRoomToken;
  }

  get lockApiUrl(): string | undefined {
    if (!this.currentServerUrl || !this.snapshot.roomId || !this.currentRoomToken) return undefined;
    const endpoint = new URL(this.currentServerUrl);
    endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
    endpoint.pathname = `/rooms/${this.snapshot.roomId}/locks`;
    endpoint.search = new URLSearchParams({ token: this.currentRoomToken }).toString();
    return endpoint.toString();
  }

  onData(listener: (message: Record<string, unknown>, senderId: string) => void): vscode.Disposable {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  sendData(message: Record<string, unknown>, recipient?:string): void {
    void this.panel?.webview.postMessage({ type: "sendData", message, recipient });
  }

  async roomRequest(payload: Record<string,unknown>, signal?:AbortSignal): Promise<Record<string,unknown>> {
    const endpoint = this.lockApiUrl;
    if (!endpoint || !this.snapshot.group) throw new Error("No connected group room.");
    const url = new URL(endpoint);
    url.pathname = url.pathname.replace(/\/locks$/, "/workspace");
    return postRoom(url,payload,signal);
  }

  async host(serverInput: string, iceServers: IceServerSetting[], restore?:Checkpoint): Promise<string> {
    const server = parseServerUrl(serverInput);
    const created = await createRoom(server);
    const group = !!created.hostPeerId;
    if (restore && !group) throw new Error("Restore requires a group coordinator.");
    const invite = makeInvite(server,created.roomId,created.guestToken,group);
    if (created.hostPeerId) await this.secrets?.store(memberStorageKey(server,created.roomId),
      JSON.stringify({peerId:created.hostPeerId,token:created.hostToken,role:"host",invite}));
    await this.start({ server, roomId: created.roomId, token: created.hostToken, role: "host", iceServers, invite, group, fixedPeerId:created.hostPeerId },restore);
    return invite;
  }

  async join(inviteInput: string, iceServers: IceServerSetting[]): Promise<void> {
    const invite = parseInvite(inviteInput);
    if (invite.server !== DEFAULT_SIGNAL_SERVER) {
      const configured = vscode.workspace.getConfiguration("agentCollab").get<string>("signalingUrl");
      if (!configured || parseServerUrl(configured) !== invite.server) {
        const answer = await vscode.window.showWarningMessage("Join a room on "+invite.server+"?",
          {modal:true,detail:"This coordinator receives chat, memory and project metadata. Join only if you trust its operator."},"Trust and join");
        if (answer !== "Trust and join") return;
      }
    }
    if (!invite.group) {
      await this.start({ ...invite, role: "guest", iceServers });
      return;
    }
    const key = memberStorageKey(invite.server,invite.roomId);
    let member: {peerId:string; token:string;role?:"host"|"guest";invite?:string} | undefined;
    const stored = await this.secrets?.get(key);
    if (stored) {
      member = JSON.parse(stored) as typeof member;
    }
    if (!member) {
      const url = roomEndpoint(invite.server, "/rooms/" + invite.roomId + "/members");
      url.searchParams.set("token",invite.token);
      const response = await postRoom(url,{name:this.localPeerName});
      if (typeof response.peerId !== "string" || typeof response.token !== "string") throw new Error("Invalid membership response.");
      member = {peerId:response.peerId,token:response.token};
      await this.secrets?.store(key,JSON.stringify(member));
    }
    await this.start({ ...invite, token:member.token, fixedPeerId:member.peerId, role:member.role ?? "guest", invite:member.invite, iceServers });
  }

  async revokeMember(peerId:string):Promise<void> {
    const state = this.snapshot;
    const server = this.currentServerUrl;
    const token = this.currentRoomToken;
    if (!state.roomId || !server || !token || state.role !== "host") throw new Error("Only the room owner can remove members.");
    const result = await this.roomRequest({action:"revoke",peerId});
    if (typeof result.invite !== "string" || this.snapshot.roomId !== state.roomId) return;
    const invite = makeInvite(server,state.roomId,result.invite,true);
    await this.secrets?.store(memberStorageKey(server,state.roomId),JSON.stringify({peerId:this.localPeerId,token,role:"host",invite}));
    const {localPeerId: _peer, localPeerName: _name, ...current} = this.snapshot;
    this.update({...current,invite});
  }

  async disconnect(): Promise<void> {
    const panel = this.panel;
    this.panel = undefined;
    this.restore = undefined;
    this.currentServerUrl = undefined;
    this.currentRoomToken = undefined;
    if (panel) panel.dispose();
    this.update({ status: "idle" });
  }

  private async start(config: StartConfig, restore?:Checkpoint): Promise<void> {
    await this.disconnect();
    this.restore = restore;
    this.currentServerUrl = config.server;
    this.currentRoomToken = config.token;
    this.localPeerId = config.fixedPeerId ?? randomUUID();
    const panel = vscode.window.createWebviewPanel(
      "agentCollab.session",
      "Agent Collaboration Session",
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots:[] }
    );
    this.panel = panel;
    this.update({ status: "connecting", role: config.role, roomId: config.roomId, invite: config.invite, group:config.group });

    const nonce = randomBytes(18).toString("base64");
    panel.webview.html = renderSessionHtml(nonce,config.group ? groupTransport : "");
    const webviewConfig = {
      ...config,
      peerId: this.localPeerId,
      peerName: this.localPeerName
    };
    let remotePeerId: string | undefined;

    const messageSubscription = panel.webview.onDidReceiveMessage((message: unknown) => {
      if (this.panel !== panel || !isRecord(message) || typeof message.type !== "string") return;

      if (message.type === "ready") {
        void panel.webview.postMessage({ type: "start", config: webviewConfig });
      } else if (config.group && message.type === "group.state") {
        const status = parseStatus(message.status);
        if (!status) return;
        const peers = Array.isArray(message.peers) ? message.peers.filter((value): value is RoomPeer =>
          isRecord(value) && typeof value.peerId === "string" && typeof value.name === "string" &&
          (value.role === "host" || value.role === "guest")) : [];
        this.update({status,group:true,peers,roomId:config.roomId,role:config.role,invite:this.snapshot.invite ?? config.invite,
          detail:typeof message.detail === "string" ? message.detail : undefined});
      } else if (config.group && ["group.changed","group.locks","group.board"].includes(message.type)) {
        for (const listener of this.dataListeners) listener({type:message.type,revision:message.revision,locks:message.locks,waiting:message.waiting},"");
      } else if (config.group && message.type === "group.data" && isRecord(message.message) && typeof message.sender === "string") {
        if (this.snapshot.peers?.some(peer => peer.peerId === message.sender)) {
          for (const listener of this.dataListeners) listener(message.message,message.sender);
        }
      } else if (message.type === "status") {
        const status = parseStatus(message.status);
        if (status) {
          if (status !== "connected") remotePeerId = undefined;
          this.update({
            status,
            remotePeerId,
            role: config.role,
            roomId: config.roomId,
            invite: config.invite,
            remotePeerName: typeof message.peerName === "string" ? message.peerName : undefined,
            detail: typeof message.detail === "string" ? message.detail : undefined
          });
        }
      } else if (message.type === "peer") {
        remotePeerId = typeof message.id === "string" ? message.id : undefined;
        this.update({
          status: "connected",
          remotePeerId,
          role: config.role,
          roomId: config.roomId,
          invite: config.invite,
          remotePeerName: typeof message.name === "string" ? message.name : "Collaborator"
        });
      } else if (message.type === "data" && isRecord(message.message) && remotePeerId) {
        for (const listener of this.dataListeners) listener(message.message, remotePeerId);
      }
    });

    const disposeSubscription = panel.onDidDispose(() => {
      messageSubscription.dispose();
      disposeSubscription.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.restore = undefined;
        this.currentRoomToken = this.currentServerUrl = undefined;
        this.update({ status: "idle" });
      }
    });
  }

  private update(next: Omit<SessionSnapshot, "localPeerName" | "localPeerId">): void {
    this.snapshot = { localPeerName: this.localPeerName, localPeerId: this.localPeerId, ...next };
    this.onChange(this.snapshot);
  }
}

interface StartConfig extends Invite {
  role: "host" | "guest";
  iceServers: IceServerSetting[];
  invite?: string;
  fixedPeerId?: string;
}

async function createRoom(server: string): Promise<{ roomId: string; hostToken: string; guestToken: string; hostPeerId?:string }> {
  const apiUrl = new URL(server);
  apiUrl.protocol = apiUrl.protocol === "wss:" ? "https:" : "http:";
  apiUrl.pathname = "/rooms";
  apiUrl.searchParams.set("mode","group");
  try {
    const response = await fetch(apiUrl, {method:"POST",redirect:"error",signal:AbortSignal.timeout(15000)});
    const payload: unknown = await response.json();
    if (!response.ok || !isRecord(payload) || typeof payload.roomId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(payload.roomId) || typeof payload.hostToken !== "string" || typeof payload.guestToken !== "string" ||
        ![payload.hostToken,payload.guestToken].every(token=>/^[a-zA-Z0-9_-]{40,64}$/.test(token)) ||
        (payload.mode === "group" && (typeof payload.hostPeerId !== "string" || !/^[0-9a-f-]{36}$/i.test(payload.hostPeerId)))) {
      throw new Error(`Room creation failed (${response.status}).`);
    }
    return { roomId: payload.roomId, hostToken: payload.hostToken, guestToken: payload.guestToken, hostPeerId:payload.mode === "group" && typeof payload.hostPeerId === "string" ? payload.hostPeerId : undefined };
  } catch (error) {
    throw new Error(`Could not create a collaboration room at ${apiUrl.origin}. ${error instanceof Error ? error.message : String(error)}`);
  }
}

function makeInvite(server: string, roomId: string, token: string, group = false): string {
  const invite = new URL("agentcollab://join");
  invite.searchParams.set("server", server);
  invite.searchParams.set("roomId", roomId);
  invite.searchParams.set("token", token);
  if (group) invite.searchParams.set("mode","group");
  return compactInvite(server, roomId, token, invite.toString(),group);
}

function parseInvite(input: string): Invite {
  let invite: URL;
  try {
    invite = new URL(expandInviteCode(input));
  } catch {
    throw new Error("Paste an Agent Collaboration room code or invite URL.");
  }

  if (invite.protocol !== "agentcollab:" || invite.hostname !== "join") {
    throw new Error("This is not an Agent Collaboration invite URL.");
  }

  const server = parseServerUrl(invite.searchParams.get("server") ?? "");
  const roomId = invite.searchParams.get("roomId") ?? "";
  const token = invite.searchParams.get("token") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(roomId)) throw new Error("The invite has an invalid room ID.");
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw new Error("The invite is missing its room access token.");
  return { server, roomId, token, group:invite.searchParams.get("mode") === "group" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseStatus(value: unknown): SessionStatus | undefined {
  if (value === "idle" || value === "connecting" || value === "waiting" || value === "connected" || value === "error") {
    return value;
  }
  return undefined;
}

function memberStorageKey(server:string,roomId:string):string { return "agentCollab.member/" + server + "/" + roomId; }

function roomEndpoint(server:string, pathname:string):URL {
  const url = new URL(server);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = pathname;
  return url;
}

async function postRoom(url:URL, payload:Record<string,unknown>, signal?:AbortSignal):Promise<Record<string,unknown>> {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(url,{
    method:"POST",redirect:"error",signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
    headers:{"content-type":"application/json"},body:JSON.stringify(payload)
  });
  const data:unknown = await response.json();
  if (!response.ok || !isRecord(data)) {
    const reason = isRecord(data) && typeof data.error === "string" ? data.error : String(response.status);
    if (reason === "task_changed") throw new Error("This task has changed. Refresh Project and review it again.");
    if (reason === "invalid_file_request" && ["board","task","proposal"].includes(String(payload.action))) {
      throw new Error("Project features require the 0.1.0 coordinator. Update the Worker or use the local demo.");
    }
    if (reason === "invalid_room_invite") throw new Error("The invitation expired or was replaced. Ask for a new invite.");
    if (reason === "room_full") throw new Error("This room already has 15 members.");
    throw new Error("Room request failed (" + reason + ").");
  }
  return data;
}

function renderSessionHtml(nonce: string, groupScript = ""): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src http: https: ws: wss: stun: turn: turns:;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Agent Collaboration</title>
  <style nonce="${nonce}">
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 18px; }
    .state { display: flex; align-items: center; gap: 10px; font-size: 1.15rem; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--vscode-descriptionForeground); }
    .connected .dot { background: var(--vscode-testing-iconPassed); }
    .error .dot { background: var(--vscode-errorForeground); }
    #detail { color: var(--vscode-descriptionForeground); margin-top: 12px; }
    code { overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <div id="state" class="state"><span class="dot"></span><strong id="label">Starting…</strong></div>
  <p id="detail">Opening signaling connection.</p>
  <p id="peer"></p>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    ${groupScript}
    let config;
    let signaling;
    let connection;
    let channel;
    let remoteIceQueue = [];
    let peerName;
    let peerRole;
    let role;
    let heartbeat;
    const stateNode = document.getElementById('state');
    const labelNode = document.getElementById('label');
    const detailNode = document.getElementById('detail');
    const peerNode = document.getElementById('peer');

    function status(statusName, detail) {
      stateNode.className = 'state ' + statusName;
      labelNode.textContent = statusName === 'connected' ? 'Data channel connected' :
        statusName === 'waiting' ? 'Waiting for collaborator' :
        statusName === 'error' ? 'Connection error' : 'Connecting…';
      detailNode.textContent = detail || '';
      vscode.postMessage({ type: 'status', status: statusName, detail: detail || '', peerName });
    }

    function sendSignal(type, payload) {
      if (!signaling || signaling.readyState !== WebSocket.OPEN) return;
      signaling.send(JSON.stringify({ type, payload }));
    }

    function createPeerConnection() {
      if (connection) return connection;
      connection = new RTCPeerConnection({ iceServers: config.iceServers || [] });
      connection.onicecandidate = event => {
        if (event.candidate) sendSignal('signal.ice_candidate', { candidate: event.candidate.toJSON() });
      };
      connection.onconnectionstatechange = () => {
        if (connection.connectionState === 'failed') status('error', 'WebRTC path failed. Check ICE server settings.');
      };
      connection.ondatachannel = event => attachDataChannel(event.channel);
      return connection;
    }

    function attachDataChannel(dataChannel) {
      channel = dataChannel;
      channel.onopen = () => {
        status('connected', 'Secure WebRTC data channel is open.');
        channel.send(JSON.stringify({ type: 'peer.hello', id: config.peerId, name: config.peerName }));
      };
      channel.onmessage = event => {
        try {
          const message = JSON.parse(event.data);
          if (message.type === 'peer.hello' && typeof message.name === 'string') {
            peerName = message.name;
            peerNode.textContent = 'Connected to ' + peerName;
            vscode.postMessage({ type: 'peer', id: message.id, name: peerName });
          } else {
            vscode.postMessage({ type: 'data', message });
          }
        } catch { /* Ignore non-protocol payloads until collaboration messages are added. */ }
      };
      channel.onclose = () => status('waiting', 'Data channel closed.');
    }

    async function createOffer() {
      const pc = createPeerConnection();
      attachDataChannel(pc.createDataChannel('agent-collaboration'));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendSignal('signal.offer', pc.localDescription.toJSON());
      status('connecting', 'Negotiating a peer-to-peer data channel.');
    }

    async function handleSignal(message) {
      if (message.type === 'signal.offer' && role === 'guest') {
        const pc = createPeerConnection();
        await pc.setRemoteDescription(message.payload);
        for (const candidate of remoteIceQueue) await pc.addIceCandidate(candidate);
        remoteIceQueue = [];
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendSignal('signal.answer', pc.localDescription.toJSON());
        status('connecting', 'Negotiating a peer-to-peer data channel.');
      } else if (message.type === 'signal.answer' && role === 'host' && connection) {
        await connection.setRemoteDescription(message.payload);
        for (const candidate of remoteIceQueue) await connection.addIceCandidate(candidate);
        remoteIceQueue = [];
      } else if (message.type === 'signal.ice_candidate') {
        const candidate = message.payload && message.payload.candidate;
        if (candidate && connection) {
          if (connection.remoteDescription) await connection.addIceCandidate(candidate);
          else remoteIceQueue.push(candidate);
        }
      } else if (message.type === 'error') {
        status('error', message.code || 'Signaling service rejected a message.');
      }
    }

    function startSession(nextConfig) {
      config = nextConfig;
      role = config.role;
      const url = new URL('/ws/' + encodeURIComponent(config.roomId), config.server);
      url.searchParams.set('peer_id', config.peerId);
      url.searchParams.set('role', config.role);
      url.searchParams.set('token', config.token);
      url.protocol = url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
      let retries = 0;
      let stableTimer;
      const connect = () => {
        const socket = new WebSocket(url.toString());
        signaling = socket;
        socket.onopen = () => {
          if (stableTimer) clearTimeout(stableTimer);
          stableTimer = setTimeout(() => { retries = 0; }, 30_000);
          status('waiting', 'Connected to signaling service.');
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = setInterval(() => sendSignal('signal.heartbeat', {}), 60_000);
        };
        socket.onmessage = async event => {
          try {
            const message = JSON.parse(event.data);
            if (message.type === 'session.joined') {
              status(message.peerPresent ? 'connecting' : 'waiting', message.peerPresent ? 'Collaborator found.' : 'Waiting for collaborator.');
              if (role === 'guest') createPeerConnection();
              if (role === 'host' && message.peerPresent) await createOffer();
            } else if (message.type === 'peer.joined' && role === 'host') {
              await createOffer();
            } else if (message.type === 'peer.left') {
              if (connection) connection.close();
              connection = undefined;
              channel = undefined;
              remoteIceQueue = [];
              peerName = undefined;
              peerNode.textContent = '';
              status('waiting', 'Collaborator disconnected. Waiting for another peer.');
            } else {
              await handleSignal(message);
            }
          } catch (error) {
            status('error', error instanceof Error ? error.message : String(error));
          }
        };
        socket.onerror = () => status('waiting', 'Signaling connection interrupted; reconnecting.');
        socket.onclose = () => {
          if (signaling !== socket) return;
          if (stableTimer) clearTimeout(stableTimer);
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = undefined;
          if (connection) connection.close();
          connection = undefined;
          channel = undefined;
          remoteIceQueue = [];
          peerName = undefined;
          peerNode.textContent = '';
          status('waiting', 'Signaling connection closed; reconnecting.');
          const delay = Math.min(30_000, 1_000 * (2 ** Math.min(retries++, 5)));
          setTimeout(connect, delay);
        };
      };
      connect();
    }

    window.addEventListener('message', event => {
      if (event.data?.type === 'start') {
        if (event.data.config.group) startGroupTransport(vscode,event.data.config);
        else startSession(event.data.config);
      }
      if (event.data && event.data.type === 'sendData' && channel && channel.readyState === 'open') {
        channel.send(JSON.stringify(event.data.message));
      }
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
