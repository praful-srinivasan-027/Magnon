import { roomStorageId } from "./coordinator";
import { ProjectView } from "./projectView";
import * as os from "node:os";
import { RoomChat } from "./roomChat";
import { runManaged } from "./harness";
import { installedCLI } from "./runner";
import * as path from "node:path";
import * as vscode from "vscode";
import { activateAgentBridge, AgentId, clearAgentBridge, getAgentChoices, mcpEndpoint } from "./agentBridge";
import { FileLockManager } from "./locks";
import { CollaborationSession, IceServerSetting, SessionSnapshot } from "./session";
import { WorkspaceSync } from "./workspaceSync";
import { WriteBroker } from "./writeBroker";

export function activate(context: vscode.ExtensionContext): void {
  const configuration = vscode.workspace.getConfiguration("agentCollab");
  const peerName = configuration.get<string>("peerName")?.trim() || os.hostname();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "agentCollab.showSession";
  let locks: FileLockManager | undefined;
  let sync: WorkspaceSync | undefined;
  let broker: WriteBroker | undefined;
  let bridgeRoomId: string | undefined;
  let bridgeAgents: AgentId[] = [];
  let bridgeSelection = "";
  let bridgeQueue = Promise.resolve();
  const selectionKey = "agentCollab.externalAgents.v6";
  const log = vscode.window.createOutputChannel("Agent Collaboration");
  let selectedAgents = context.workspaceState.get<AgentId[]>(selectionKey, []);

  let project: ProjectView | undefined;
  let chat: RoomChat | undefined;
  let lockBackendUrl: string | undefined;
  const session = new CollaborationSession(peerName, (snapshot) => {
    updateStatus(status, snapshot);
    locks?.setLocalPeerId(snapshot.localPeerId);
    const lockApiUrl = snapshot.status === "connected" && (snapshot.group || snapshot.remotePeerId) ? session.lockApiUrl : undefined;
    if (lockApiUrl !== lockBackendUrl) {
      lockBackendUrl = lockApiUrl;
      locks?.setBackend(lockApiUrl ? async (payload) => {
        const response = await fetch(lockApiUrl, {
          method: "POST", redirect:"error", signal:AbortSignal.timeout(6000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        const body: unknown = await response.json();
        if (!response.ok) throw new Error(`Lock service rejected the request (${response.status}).`);
        if (typeof body !== "object" || body === null) throw new Error("Lock service returned an invalid response.");
        const result = body as Record<string,unknown>;
        if (snapshot.group && payload.action !== "list" && result.lock && typeof result.lock === "object") {
          result.lock = {...result.lock,path:payload.path};
        }
        return result;
      } : undefined);
    }

    if (snapshot.status === "connected") {
      sync?.peerListChanged();
      void sync?.start().catch((error) => vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)));
    } else {
      broker?.dispose();
      broker = undefined;
      sync?.stop();
    }
    queueBridge();
    chat?.refresh();
    project?.refresh();
  },context.secrets);

  function queueBridge(): void {
    const nextRoomId = session.state.status === "connected" && (session.state.group || session.state.remotePeerId) ? session.state.roomId : undefined;
    const agents = [...selectedAgents];
    const selection = agents.slice().sort().join(",");
    bridgeQueue = bridgeQueue.then(async () => {
      if (broker && bridgeRoomId === nextRoomId && bridgeSelection === selection) return;
      broker?.dispose();
      broker = undefined;
      if (bridgeRoomId && bridgeAgents.length) await clearAgentBridge(bridgeRoomId, bridgeAgents);
      bridgeRoomId = undefined;
      bridgeAgents = [];
      bridgeSelection = "";
      if (!nextRoomId || !session.signalingUrl || session.state.status !== "connected" || session.state.roomId !== nextRoomId) return;
      try {
        const roomCapability = session.roomCapability;
        if (!roomCapability) return;
        if (!locks || !sync) throw new Error("Workspace synchronization is not ready.");
        broker = new WriteBroker(locks, sync, mcpEndpoint(session.signalingUrl, nextRoomId, roomCapability),()=>project?.refresh("local"));
        await broker.start(agents);
        chat?.refresh();
        project?.refresh();
        if (!agents.length) {
          bridgeRoomId = nextRoomId;
          bridgeSelection = selection;
          return;
        }
        const endpoints = Object.fromEntries(agents.map(agent => [agent, broker!.endpoint(agent, nextRoomId)]));
        const result = await activateAgentBridge(nextRoomId, session.signalingUrl, roomCapability, agents, endpoints);
        if (session.state.status !== "connected" || session.state.roomId !== nextRoomId) {
          broker?.dispose();
          broker = undefined;
          await clearAgentBridge(nextRoomId, agents);
          return;
        }
        bridgeRoomId = nextRoomId;
        bridgeAgents = agents;
        bridgeSelection = selection;
        if (!result.roomFileReady) {
          void vscode.window.showWarningMessage("Room memory context needs one workspace folder open.");
        } else if (result.configuredAgents.length) {
          void vscode.window.showInformationMessage(`Room tools are ready for ${result.configuredAgents.join(", ")}. Restart an open agent chat to load it.`);
        }
      } catch (error) {
        broker?.dispose();
        broker = undefined;
        await clearAgentBridge(nextRoomId, agents).catch(() => undefined);
        if (agents.length && session.state.status === "connected" && session.state.roomId === nextRoomId && session.roomCapability && session.signalingUrl && locks && sync) {
          broker = new WriteBroker(locks, sync, mcpEndpoint(session.signalingUrl, nextRoomId, session.roomCapability),()=>project?.refresh("local"));
          await broker.start([]);
          chat?.refresh();
          project?.refresh();
          bridgeRoomId = nextRoomId;
        }
        void vscode.window.showWarningMessage(`Could not configure room tools: ${error instanceof Error ? error.message : String(error)}`);
      }
    }).catch((error) => {
      void vscode.window.showWarningMessage(`Could not update room memory connection: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  async function selectAgents(): Promise<void> {
    const choices = await getAgentChoices();
    const items = choices.map((agent) => ({
      label: agent.name,
      description: agent.detected ? "Detected on this machine" : "Not detected",
      detail: "Optional external chat with ordinary OS access. Use Run Managed Agent for isolation.",
      id: agent.id,
      picked: selectedAgents.includes(agent.id)
    }));
    const selected = await vscode.window.showQuickPick(items, {
      title: "External chat integrations · outside managed isolation",
      placeHolder: "Select agents for this workspace, then press Enter",
      canPickMany: true,
      ignoreFocusOut: true
    });
    if (!selected) return;
    selectedAgents = selected.map((agent) => agent.id);

    await context.workspaceState.update(selectionKey, selectedAgents);
    queueBridge();
    const missing = choices.filter((agent) => selectedAgents.includes(agent.id) && !agent.detected);
    if (missing.length) {
      const action = await vscode.window.showInformationMessage(
        `${missing.map((agent) => agent.name).join(", ")} ${missing.length === 1 ? "was" : "were"} not detected. Set up the agent and sign in to use it.`,
        "Set up an agent"
      );
      if (action) await openAgentSetup();
    }
  }
  locks = new FileLockManager(session.localPeerId);
  sync = new WorkspaceSync(session, locks, (message, backups) => {
    chat?.refresh();
    project?.refresh();
    log.appendLine(message);
    if (backups) log.appendLine("Local backups in " + backups);
    const actions = backups ? ["Show backups"] : [];
    const notice = session.state.status === "connected" && sync?.ready
      ? vscode.window.showInformationMessage(message, "Run managed agent", ...actions)
      : vscode.window.showWarningMessage(message, ...actions);
    void notice.then(choice => {
      if (choice === "Run managed agent") void vscode.commands.executeCommand("agentCollab.runManaged");
      if (choice === "Show backups" && backups) void vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(backups));
    });
  }, context.globalStorageUri.fsPath,()=>project?.refresh("local"));

  chat = new RoomChat(context.workspaceState, () => ({
    id:session.state.roomId && roomStorageId(session.signalingUrl,session.state.roomId),wireId:session.state.roomId,
    status:session.state.status,peer:session.state.remotePeerName,peerId:session.state.remotePeerId,
    peers:session.state.group ? session.state.peers : undefined,ready:!!sync?.ready && !!broker
  }), task=>runManaged(sync!,broker,log,task), (message,recipient)=>session.sendData(message,recipient));
  project = new ProjectView(context,session,sync,locks,chat,()=>broker,async cp=>{
    if (!["idle","error"].includes(session.state.status)) throw new Error("Disconnect from the current room before resuming.");
    const server = vscode.workspace.getConfiguration("agentCollab").get<string>("signalingUrl")!;
    const invite = await session.host(server,getIceServers(),cp);
    await vscode.env.clipboard.writeText(invite);
    void vscode.window.showInformationMessage("Restoring checkpoint. A new room invite was copied.");
  });
  chat.plan = text=>project!.create(text);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("agentCollab.chat",chat),
    { dispose: () => broker?.dispose() },
    log, status,
    locks,
    sync,
    session.onData((message, senderId) => {
      const state = session.state;
      if (state.status !== "connected" || (!state.group && senderId !== state.remotePeerId)) return;
      if (!senderId && (message.type === "group.board" || message.type === "group.locks")) {
        if (message.type==="group.board") project?.refresh("board");
        else {
          locks.lockEvent(message.locks);
          project?.lockEvent(message);
        }
        return;
      }
      if (typeof message.type === "string" && message.type.startsWith("chat.")) chat?.receive(message,senderId);
      if (typeof message.type === "string" && (message.type.startsWith("file.") || message.type.startsWith("group."))) {
        void sync?.receive(message, senderId).catch((error) => {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        });
      }
    }),
    vscode.commands.registerCommand("agentCollab.hostSession", () => hostSession(session)),
    vscode.commands.registerCommand("agentCollab.joinSession", () => joinSession(session)),
    vscode.commands.registerCommand("agentCollab.disconnect", () => session.disconnect()),
    vscode.commands.registerCommand("agentCollab.showSession", () => showSession(session, locks!, sync!, selectAgents, selectedAgents.length)),
    vscode.commands.registerCommand("agentCollab.selectAgents", selectAgents),
    vscode.commands.registerCommand("agentCollab.setupAgent", openAgentSetup),
    vscode.commands.registerCommand("agentCollab.runManaged", () => vscode.commands.executeCommand("agentCollab.chat.focus")),
    vscode.commands.registerCommand("agentCollab.customRun", async () => {
      try { await runManaged(sync!, broker, log); }
      catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        log.appendLine(text);
        void vscode.window.showErrorMessage(text, "Show output").then(choice => { if (choice) log.show(); });
      }
    }),
    vscode.commands.registerCommand("agentCollab.showLocks", () => showLocks(session, locks!)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void session.disconnect(); }),
    { dispose: () => void session.disconnect() }
  );

  updateStatus(status, session.state);
  status.show();
}

export function deactivate(): void {}

async function hostSession(session: CollaborationSession): Promise<void> {
  const configuration = vscode.workspace.getConfiguration("agentCollab");
  const serverUrl = configuration.get<string>("signalingUrl", "wss://agent-collab-signaling.agent-collab-vscode.workers.dev");

  try {
    const invite = await session.host(serverUrl, getIceServers());
    await vscode.env.clipboard.writeText(invite);
    void vscode.window.showInformationMessage("Session started. Room invitation copied to clipboard.");
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function joinSession(session: CollaborationSession): Promise<void> {
  const invite = await vscode.window.showInputBox({
    title: "Join a collaboration session",
    prompt: "Paste the room code or invite URL from your host",
    placeHolder: "Paste room code",
    ignoreFocusOut: true
  });
  if (!invite) return;

  try {
    await session.join(invite, getIceServers());
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function showLocks(session: CollaborationSession, locks: FileLockManager): Promise<void> {
  const list = await locks.list();
  if (!list.length) { void vscode.window.showInformationMessage("No active leases."); return; }
  await vscode.window.showQuickPick(list.map(lock => ({
    label:lock.path, description:lock.ownerId === session.localPeerId ? "This laptop" : session.state.peers?.find(peer=>peer.peerId === lock.ownerId)?.name ?? "Other laptop",
    detail:"Expires in " + Math.max(0,Math.ceil((lock.expiresAt-Date.now())/1000)) + "s unless renewed"
  })),{title:"Managed file leases"});
}

function getIceServers(): IceServerSetting[] {
  return vscode.workspace.getConfiguration("agentCollab").get<IceServerSetting[]>("iceServers", []);
}

function updateStatus(status: vscode.StatusBarItem, snapshot: SessionSnapshot): void {
  if (snapshot.status === "connected") {
    status.text = `$(radio-tower) Agent Collab: ${snapshot.group ? (snapshot.peers?.length ?? 0) + 1 + "/15" : snapshot.remotePeerName ?? "connected"}`;
    status.tooltip = "Room connected. Click for session details.";
  } else if (snapshot.status === "waiting") {
    status.text = "$(broadcast) Agent Collab: waiting";
    status.tooltip = snapshot.detail ?? "Waiting for a collaborator. Click for session details.";
  } else if (snapshot.status === "connecting") {
    status.text = "$(sync~spin) Agent Collab: connecting";
    status.tooltip = snapshot.detail ?? "Connecting to signaling and negotiating WebRTC.";
  } else if (snapshot.status === "error") {
    status.text = "$(error) Agent Collab: error";
    status.tooltip = snapshot.detail ?? "Session connection failed. Click for details.";
  } else {
    status.text = "$(radio-tower) Agent Collab: offline";
    status.tooltip = "No collaboration session. Click for session details.";
  }
}

async function showSession(session: CollaborationSession, locks: FileLockManager, sync: WorkspaceSync, selectAgents: () => Promise<void>, agentCount: number): Promise<void> {
  const snapshot = session.state;
  const items: (vscode.QuickPickItem & { action: string })[] = [];
  if (snapshot.status === "idle" || snapshot.status === "error") {
    items.push({label:"$(history) Resume project from Git",action:"resumeProject"});
    items.push({ label: "$(add) Host a room", action: "host" }, { label: "$(sign-in) Join a room", action: "join" });
  }
  if (snapshot.status === "connected") items.push({label:"$(play) Run managed agent",description:sync.ready ? "Ready" : "Checking workspace",action:"run"});
  items.push({ label: "$(person) External chat integrations", description: `${agentCount} selected`, action: "agents" });
  items.push({ label: "$(extensions) Set up a coding agent", action: "setup" });
  if (snapshot.group && snapshot.status === "connected") {
    items.push({label:"$(tasklist) Project board",action:"project.focus"},
      {label:"$(browser) Run preview",action:"preview"},{label:"$(cloud-upload) Save checkpoint",action:"saveCheckpoint"},
      {label:"$(history) Restore files",action:"restoreFiles"},{label:"$(sync) Retry sync",action:"retrySync"});
    items.push({label:"$(organization) Room members",description:(snapshot.peers?.length ?? 0)+1+"/15 online",action:"members"});
  }
  if (snapshot.invite) items.push({ label: "$(copy) Copy invite", action: "invite" });
  if (snapshot.status === "connected") items.push({ label: "$(lock) Show file locks", description: `${locks.currentLocks.length} held locally`, action: "locks" });
  if (snapshot.status !== "idle") items.push({ label: "$(debug-disconnect) Disconnect", action: "disconnect" });

  const selected = await vscode.window.showQuickPick(items, {
    title: "Agent Collaboration",
    placeHolder: snapshot.remotePeerName ? `Connected to ${snapshot.remotePeerName}` : snapshot.detail ?? "Choose an action"
  });
  if (selected && ["project.focus","preview","saveCheckpoint","restoreFiles","resumeProject","retrySync"].includes(selected.action)) {
    await vscode.commands.executeCommand("agentCollab."+selected.action);
  } else if (selected?.action === "host") await hostSession(session);
  else if (selected?.action === "members") await showMembers(session);
  else if (selected?.action === "run") await vscode.commands.executeCommand("agentCollab.runManaged");
  else if (selected?.action === "join") await joinSession(session);
  else if (selected?.action === "agents") await selectAgents();
  else if (selected?.action === "setup") await openAgentSetup();
  else if (selected?.action === "invite" && snapshot.invite) {
    await vscode.env.clipboard.writeText(snapshot.invite);
    void vscode.window.showInformationMessage("Room invitation copied to clipboard.");
  } else if (selected?.action === "disconnect") {
    await session.disconnect();
  } else if (selected?.action === "locks") {
    await showLocks(session, locks);
  }
}

async function showMembers(session:CollaborationSession):Promise<void> {
  const state = session.state;
  if (!state.group || state.status !== "connected") return;
  try {
    const result = await session.roomRequest({action:"members"});
    if (!Array.isArray(result.members)) throw new Error("Room member list is unavailable.");
    const members = result.members as {peerId:string; name:string; role:string; online:boolean}[];
    const picked = await vscode.window.showQuickPick(members.map(member=>({
      label:member.name,
      description:[member.peerId === session.localPeerId ? "You" : "",member.role === "host" ? "Owner" : "",member.online ? "Online" : "Offline"].filter(Boolean).join(" · "),
      member
    })),{title:"Room members",placeHolder:state.role === "host" ? "Select a member to manage access" : "View member status"});
    if (!picked || picked.member.peerId === session.localPeerId || state.role !== "host") return;
    const choice = await vscode.window.showWarningMessage("Remove " + picked.member.name + " from this room?",{modal:true},"Remove member");
    if (choice === "Remove member") {
      await session.revokeMember(picked.member.peerId);
      const copy = await vscode.window.showInformationMessage("Member removed. The room invite was replaced.","Copy new invite");
      if (copy && session.state.invite) await vscode.env.clipboard.writeText(session.state.invite);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function openAgentSetup(): Promise<void> {
  const selected = await vscode.window.showQuickPick([
    { label: "Codex", action: "codex" },
    { label: "Claude Code", action: "claude" },
    { label: "Gemini CLI", action: "gemini" },
    { label: "Antigravity", action: "antigravity" }
  ], { title: "Set up a coding agent", placeHolder: "Choose an agent to open its setup page" });
  if (selected?.action === "codex" || selected?.action === "claude") {
    const extensionId = selected.action === "codex" ? "openai.chatgpt" : "anthropic.claude-code";
    await vscode.commands.executeCommand("workbench.extensions.search", `@id:${extensionId}`);
  } else if (selected?.action === "antigravity") {
    const exe = await installedCLI("agy");
    if (!exe) {
      await vscode.env.openExternal(vscode.Uri.parse("https://antigravity.google/docs/install/"));
      return;
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const rel = path.relative(folder.uri.fsPath, exe);
      if (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
        throw new Error("Select an Antigravity installation outside this project.");
      }
    }
    const choice = await vscode.window.showInformationMessage(
      "Open Antigravity CLI for sign-in only. Use Run Managed Agent for room tasks.", "Open sign-in");
    if (choice) vscode.window.createTerminal({name:"Antigravity sign-in", shellPath:exe, shellArgs:[], cwd:os.tmpdir()}).show();
  } else if (selected?.action === "gemini") {
    await vscode.env.openExternal(vscode.Uri.parse("https://github.com/google-gemini/gemini-cli#quickstart"));
  }
}
