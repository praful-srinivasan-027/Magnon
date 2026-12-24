import { createHash } from "node:crypto";
import * as path from "node:path";

export const MAX_SYNC_FILE_BYTES = 4 * 1024 * 1024;
const SOURCE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".css", ".go", ".h", ".hpp", ".html", ".java", ".js", ".jsx",
  ".json", ".kt", ".md", ".mjs", ".php", ".py", ".rb", ".rs", ".scss", ".sh", ".sql", ".swift",
  ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml",
  ".cjs", ".vue", ".svelte", ".astro", ".sass", ".less", ".jsonc", ".mdx", ".svg",
  ".prisma", ".graphql", ".gql", ".ini", ".csv", ".properties", ".gradle"
]);

export type Packet = Record<string, unknown>;
export type Snapshot = { content: string | null; version: string };
const missing: Snapshot = { content: null, version: "missing" };
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const NAMED_FILES = new Set([".gitignore", ".dockerignore", ".editorconfig", "dockerfile", "makefile", "readme", "license"]);

export function pathProblem(file: unknown): string | undefined {
  if (typeof file !== "string" || !file || file.length > 1024) return "Use a relative file path.";
  const parts = file.split("/");
  const name = parts[parts.length - 1].toLowerCase();
  for (const [index, part] of parts.entries()) {
    const named = index === parts.length - 1 && NAMED_FILES.has(name);
    if (!part || (part.startsWith(".") && !named) || /[\\:*?"<>|\x00-\x1f]/.test(part) ||
        /[. ]$/.test(part) || /^(node_modules|dist|out|build|vendor|__pycache__|coverage)$/i.test(part) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])($|\.)/i.test(part)) {
      return "Unsafe, private or excluded path.";
    }
  }
  if (!NAMED_FILES.has(name) && !SOURCE_EXTENSIONS.has(path.posix.extname(file).toLowerCase())) {
    return "Unsupported file type. Use a supported UTF-8 source or text file.";
  }
}

export function validPath(file: unknown): file is string { return pathProblem(file) === undefined; }

export function snapshot(content: string | null): Snapshot {
  if (content === null) return missing;
  if (typeof content !== "string" || content.includes("\0") || Buffer.byteLength(content) > MAX_SYNC_FILE_BYTES ||
      Buffer.from(content).toString("utf8") !== content) throw new Error("Only UTF-8 files up to 4 MiB can be shared.");
  return { content, version: hash(content) };
}

export type Inventory = { versions: Map<string, string>; excluded: Set<string> };

export function digest({versions, excluded}: Inventory): string {
  return hash(JSON.stringify([[...versions].sort(), [...excluded].sort()]));
}
