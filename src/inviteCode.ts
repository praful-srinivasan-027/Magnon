export const DEFAULT_SIGNAL_SERVER = "wss://agent-collab-signaling.agent-collab-vscode.workers.dev";

export function compactInvite(server:string, roomId:string, token:string, fullUrl:string, group = false):string {
  const uuid = roomId.replaceAll("-", "");
  const secret = Buffer.from(token, "base64url");
  if (server !== DEFAULT_SIGNAL_SERVER || !/^[a-f0-9]{32}$/i.test(uuid) ||
      secret.length !== 32 || secret.toString("base64url") !== token) return fullUrl;
  return (group ? "AC3-" : "AC-") + Buffer.concat([Buffer.from(uuid, "hex"), secret]).toString("base64url");
}

export function expandInviteCode(input:string):string {
  const code = input.trim();
  const group = code.startsWith("AC3-");
  if (!group && !code.startsWith("AC-")) return code;
  const encoded = code.slice(group ? 4 : 3);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length !== 48 || bytes.toString("base64url") !== encoded) {
    throw new Error("Invalid room code. Copy the complete code from the host.");
  }
  const hex = bytes.subarray(0,16).toString("hex");
  const roomId = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
  const url = new URL("agentcollab://join");
  url.searchParams.set("server", DEFAULT_SIGNAL_SERVER);
  url.searchParams.set("roomId", roomId);
  url.searchParams.set("token", bytes.subarray(16).toString("base64url"));
  if (group) url.searchParams.set("mode", "group");
  return url.toString();
}
