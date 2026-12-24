import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { installedCLI } from "./runner";

const SERVER_NAME = "agent_collab_room_memory";

export interface AgentBridgeResult {
  roomFileReady: boolean;
  configuredAgents: string[];
}

export type AgentId = "codex" | "claude" | "gemini" | "antigravity";

export interface AgentChoice {
  id: AgentId;
  name: string;
  detected: boolean;
}

export async function getAgentChoices(): Promise<AgentChoice[]> {
  const home = os.homedir();
  const [codex, claudeDirectory, claudeFile, gemini, antigravity] = await Promise.all([
    exists(process.env.CODEX_HOME || path.join(home, ".codex")),
    exists(path.join(home, ".claude")),
    exists(path.join(home, ".claude.json")),
    exists(path.join(home, ".gemini")),
    exists(path.join(home, ".gemini", "config", "mcp_config.json"))
  ]);
  return [
    { id: "codex", name: "Codex", detected: codex || Boolean(vscode.extensions.getExtension("openai.chatgpt")) },
    { id: "claude", name: "Claude Code", detected: claudeDirectory || claudeFile || Boolean(vscode.extensions.getExtension("anthropic.claude-code")) },
    { id: "gemini", name: "Gemini CLI", detected: gemini },
    { id: "antigravity", name: "Antigravity", detected: antigravity || Boolean(await installedCLI("agy")) || await executableOnPath("agy") }
  ];
}

/** Writes room context and connects installed local agents to the room MCP server. */
export async function activateAgentBridge(roomId: string, signalingUrl: string, roomCapability: string, agents: readonly AgentId[], agentEndpoints?: Partial<Record<AgentId, string>>): Promise<AgentBridgeResult> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length !== 1) return { roomFileReady: false, configuredAgents: [] };

  const roomDirectory = vscode.Uri.joinPath(folders[0].uri, ".agent-collab");
  const roomFile = vscode.Uri.joinPath(roomDirectory, "current-room");
  await ignoreRoomMetadata(folders[0].uri.fsPath);
  await vscode.workspace.fs.createDirectory(roomDirectory);
  await vscode.workspace.fs.writeFile(roomFile, Buffer.from(roomId, "utf8"));

  const endpoint = mcpEndpoint(signalingUrl, roomId, roomCapability);
  const home = os.homedir();
  const configuredAgents: string[] = [];

  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  const codexConfig = path.join(codexHome, "config.toml");
  if (agents.includes("codex")) {
    await updateCodexConfig(codexConfig, agentEndpoints?.codex ?? endpoint, roomId);
    configuredAgents.push("Codex");
  }

  const claudeConfig = path.join(home, ".claude.json");
  if (agents.includes("claude")) {
    await updateJsonConfig(claudeConfig, "http", agentEndpoints?.claude ?? endpoint, roomId);
    configuredAgents.push("Claude Code");
  }

  const geminiDirectory = path.join(home, ".gemini");
  const geminiConfig = path.join(geminiDirectory, "settings.json");
  if (agents.includes("gemini")) {
    await fs.mkdir(geminiDirectory, { recursive: true });
    await updateJsonConfig(geminiConfig, "httpUrl", agentEndpoints?.gemini ?? endpoint, roomId);
    configuredAgents.push("Gemini CLI");
  }

  if (agents.includes("antigravity")) {
    await updateJsonConfig(path.join(home, ".gemini", "config", "mcp_config.json"), "serverUrl", agentEndpoints?.antigravity ?? endpoint, roomId);
    configuredAgents.push("Antigravity");
  }

  return { roomFileReady: true, configuredAgents };
}

/** Keep the room UUID out of commits without changing the shared .gitignore. */
async function ignoreRoomMetadata(workspacePath: string): Promise<void> {
  const dotGitPath = path.join(workspacePath, ".git");
  let gitDirectory = dotGitPath;
  try {
    const info = await fs.stat(dotGitPath);
    if (info.isFile()) {
      const marker = await fs.readFile(dotGitPath, "utf8");
      const match = marker.match(/^gitdir:\s*(.+)\s*$/m);
      if (!match) return;
      gitDirectory = path.resolve(workspacePath, match[1]);
    } else if (!info.isDirectory()) {
      return;
    }
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }

  const excludePath = path.join(gitDirectory, "info", "exclude");
  let content = "";
  try {
    content = await fs.readFile(excludePath, "utf8");
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  if (content.split(/\r?\n/).some((line) => line.trim() === ".agent-collab/")) return;
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  await fs.appendFile(excludePath, `${content && !content.endsWith("\n") ? "\n" : ""}.agent-collab/\n`);
}

export async function clearAgentBridge(roomId: string, agents: readonly AgentId[]): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 1) {
    const roomFile = vscode.Uri.joinPath(folders[0].uri, ".agent-collab", "current-room");
    try {
      const currentRoomId = Buffer.from(await vscode.workspace.fs.readFile(roomFile)).toString("utf8").trim();
      if (currentRoomId === roomId) await vscode.workspace.fs.delete(roomFile);
    } catch {
      // The room file may not exist if the workspace changed during disconnect.
    }
  }

  const home = os.homedir();
  const cleanup: Promise<void>[] = [];
  if (agents.includes("codex")) cleanup.push(removeCodexRoomConfig(path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "config.toml"), roomId));
  if (agents.includes("claude")) cleanup.push(removeJsonRoomConfig(path.join(home, ".claude.json"), roomId));
  if (agents.includes("gemini")) cleanup.push(removeJsonRoomConfig(path.join(home, ".gemini", "settings.json"), roomId));
  if (agents.includes("antigravity")) cleanup.push(removeJsonRoomConfig(path.join(home, ".gemini", "config", "mcp_config.json"), roomId));
  const results = await Promise.allSettled(cleanup);
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) throw failure.reason;
}

export function mcpEndpoint(signalingUrl: string, roomId: string, roomCapability: string): string {
  const endpoint = new URL(signalingUrl);
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  endpoint.pathname = "/mcp";
  endpoint.search = new URLSearchParams({ room_id: roomId, token: roomCapability }).toString();
  endpoint.hash = "";
  return endpoint.toString().replace(/\/$/, "");
}

async function updateJsonConfig(filePath: string, transportField: "http" | "httpUrl" | "serverUrl", endpoint: string, roomId: string): Promise<void> {
  let config: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error("MCP settings file must contain a JSON object.");
    config = parsed;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const servers = isRecord(config.mcpServers) ? config.mcpServers : {};
  const existing = servers[SERVER_NAME];
  if (isRecord(existing)) assertRoomAvailable(existing.url ?? existing.httpUrl ?? existing.serverUrl, roomId);
  servers[SERVER_NAME] = transportField === "http"
    ? { type: "http", url: endpoint }
    : transportField === "httpUrl" ? { httpUrl: endpoint } : { serverUrl: endpoint };
  config.mcpServers = servers;
  await writeAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

async function updateCodexConfig(filePath: string, endpoint: string, roomId: string): Promise<void> {
  let config = "";
  try {
    config = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const header = `[mcp_servers.${SERVER_NAME}]`;
  const start = config.indexOf(header);
  const block = `${header}\nurl = ${JSON.stringify(endpoint)}\nenabled_tools = ["search_room_memory", "save_room_memory", "acquire_file_lock", "read_locked_file", "write_locked_file", "release_file_lock"]\n`;
  if (start < 0) {
    config = `${config.trimEnd()}${config.trim() ? "\n\n" : ""}${block}`;
  } else {
    const afterHeader = start + header.length;
    const nextSectionOffset = config.slice(afterHeader).search(/\n\s*\[/);
    const end = nextSectionOffset < 0 ? config.length : afterHeader + nextSectionOffset + 1;
    const existingUrl = config.slice(afterHeader, end).match(/^\s*url\s*=\s*("(?:\\.|[^"])*")/m)?.[1];
    if (existingUrl) assertRoomAvailable(JSON.parse(existingUrl), roomId);
    config = `${config.slice(0, start)}${block}${config.slice(end)}`;
  }
  await writeAtomically(filePath, config);
}

function assertRoomAvailable(value: unknown, roomId: string): void {
  if (typeof value !== "string") throw new Error("The existing Agent Collaboration settings could not be read.");
  try {
    if (new URL(value).searchParams.get("room_id") === roomId) return;
  } catch { /* Report the existing configuration below. */ }
  throw new Error("This agent is configured for another room. Disconnect that room before connecting this one.");
}

async function removeCodexRoomConfig(filePath: string, roomId: string): Promise<void> {
  let config: string;
  try { config = await fs.readFile(filePath, "utf8"); } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  const header = `[mcp_servers.${SERVER_NAME}]`;
  const start = config.indexOf(header);
  if (start < 0) return;
  const afterHeader = start + header.length;
  const nextSectionOffset = config.slice(afterHeader).search(/\n\s*\[/);
  const end = nextSectionOffset < 0 ? config.length : afterHeader + nextSectionOffset + 1;
  const block = config.slice(start, end);
  if (!block.includes(`room_id=${roomId}`)) return;
  const next = `${config.slice(0, start).trimEnd()}${config.slice(end).trimStart() ? `\n\n${config.slice(end).trimStart()}` : "\n"}`;
  await writeAtomically(filePath, next);
}

async function removeJsonRoomConfig(filePath: string, roomId: string): Promise<void> {
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    if (!isRecord(parsed)) return;
    config = parsed;
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  const servers = isRecord(config.mcpServers) ? config.mcpServers : undefined;
  const server = servers?.[SERVER_NAME];
  if (!servers || !isRecord(server)) return;
  const endpoint = [server.url, server.httpUrl, server.serverUrl].find((value): value is string => typeof value === "string");
  if (!endpoint) return;
  try {
    if (new URL(endpoint).searchParams.get("room_id") !== roomId) return;
  } catch { return; }
  delete servers[SERVER_NAME];
  await writeAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

async function writeAtomically(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.agent-collab-tmp`;
  await fs.writeFile(tempPath, content, { mode: 0o600 });
  await fs.rename(tempPath, filePath);
}

async function executableOnPath(name: string): Promise<boolean> {
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const suffixes = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      try {
        await fs.access(path.join(directory, name + suffix.toLowerCase()), fs.constants.X_OK);
        return true;
      } catch { /* Continue checking the remaining locations. */ }
    }
  }
  return false;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}
