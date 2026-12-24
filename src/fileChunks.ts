import { MAX_SYNC_FILE_BYTES, snapshot, Snapshot } from "./syncFiles";

// Base64 chunks stay comfortably below the room's 64 KiB message limit.
export const CHUNK_CHARS = 24000;
export const MAX_ENCODED_CHARS = Math.ceil(MAX_SYNC_FILE_BYTES / 3) * 4;
export function encodeFile(value: Snapshot): string {
  if (value.content === null) throw new Error("The source file disappeared.");
  return Buffer.from(value.content).toString("base64");
}
export function splitFile(encoded: string): string[] {
  if (encoded.length > MAX_ENCODED_CHARS) throw new Error("File exceeds the sharing limit.");
  return Array.from({length:Math.max(1,Math.ceil(encoded.length / CHUNK_CHARS))},
    (_,i)=>encoded.slice(i*CHUNK_CHARS,(i+1)*CHUNK_CHARS));
}
export function decodeFile(encoded: unknown, version: string): Snapshot {
  if (typeof encoded !== "string" || encoded.length > MAX_ENCODED_CHARS) throw new Error("Invalid file transfer.");
  const bytes = Buffer.from(encoded,"base64");
  if (bytes.toString("base64") !== encoded) throw new Error("Invalid file encoding.");
  const value = snapshot(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes));
  if (value.version !== version) throw new Error("File content did not match the reviewed version.");
  return value;
}
export function validChunk(part:unknown, index:unknown, count:unknown): part is string {
  return typeof part === "string" && Number.isSafeInteger(index) && Number.isSafeInteger(count) &&
    (index as number) >= 0 && (count as number) > 0 && (index as number) < (count as number) &&
    (count as number) <= Math.ceil(MAX_ENCODED_CHARS / CHUNK_CHARS) && part.length <= CHUNK_CHARS &&
    ((index as number) === (count as number)-1 || part.length === CHUNK_CHARS) && /^[A-Za-z0-9+/=]*$/.test(part);
}
