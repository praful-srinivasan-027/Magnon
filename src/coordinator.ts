import { createHash } from "node:crypto";
import { DEFAULT_SIGNAL_SERVER } from "./inviteCode";

export function parseServerUrl(input:string):string {
  let url:URL;
  try { url = new URL(input.trim()); }
  catch { throw new Error("Enter a WebSocket coordinator address."); }
  const local = ["localhost","127.0.0.1","[::1]"].includes(url.hostname);
  if (url.protocol!=="wss:" && !(url.protocol==="ws:" && local)) {
    throw new Error("Use wss:// for remote coordinators. Plain ws:// is limited to localhost.");
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash || url.pathname!=="/") {
    throw new Error("Enter only the coordinator address without credentials, paths or query parameters.");
  }
  return url.origin;
}

// A custom coordinator controls the UUIDs it issues. Never reuse a different
// service's history, local drafts or cached source when IDs happen to match.
export function roomStorageId(server:string|undefined,id:string):string {
  if (!server || server===DEFAULT_SIGNAL_SERVER) return id;
  return createHash("sha256").update(server+"\n"+id).digest("hex");
}
