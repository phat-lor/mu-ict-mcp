import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

// OMP (oh-my-pi) is not one of add-mcp's agents. It reads MCP servers from <agent dir>/mcp.json in the
// common { "mcpServers": { name: { type: "stdio", command, args } } } shape and has no CLI to add one.

export const OMP_ID = "omp";
export const OMP_NAME = "OMP (oh-my-pi)";

type Server = { command: string; args: string[] };
type Paths = { home?: string; path?: string };

const agentDir = (home = homedir()) => join(home, ".omp", "agent");
export const ompConfigPath = (home?: string) => join(agentDir(home), "mcp.json");

/** Installed when its agent directory exists or the omp binary is on PATH. */
export function ompDetected({ home, path = process.env.PATH ?? "" }: Paths = {}): boolean {
  if (existsSync(agentDir(home))) return true;
  const names = process.platform === "win32" ? ["omp.exe", "omp.cmd"] : ["omp"];
  return path.split(delimiter).some((dir) => dir && names.some((n) => existsSync(join(dir, n))));
}

/**
 * A config reached through a symlink (the file itself, or a linked ~/.omp or ~/.omp/agent) belongs
 * to a setup the user curates elsewhere: never write through it. Returns the real file path then.
 */
export function ompLinkTarget(home = homedir()): string | undefined {
  const file = ompConfigPath(home);
  try {
    if (lstatSync(file).isSymbolicLink()) return realpathSync(file);
  } catch {
    // No config file yet: its directory may still be a link.
  }
  try {
    const dir = realpathSync(agentDir(home));
    return dir === join(realpathSync(home), ".omp", "agent") ? undefined : join(dir, "mcp.json");
  } catch {
    return undefined; // no agent directory yet: connecting creates a real one
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readServers(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const config = JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: Record<string, unknown> };
  return config.mcpServers ?? {};
}

export function ompConnected(name: string, home?: string): boolean {
  try {
    return name in readServers(ompConfigPath(home));
  } catch {
    return false; // unreadable config: shown as not connected; connecting reports the real error
  }
}

/** Add or replace the server entry, keeping every other key; refuses symlinked configs. */
export async function ompUpsert(name: string, server: Server, home?: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const file = ompConfigPath(home);
  const target = ompLinkTarget(home);
  if (target) return { ok: false, error: `Its config is a link to ${target}. Add the snippet there yourself (see the manual setup card).` };
  let config: unknown = {};
  try {
    if (existsSync(file)) config = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, error: `Could not read ${file} as JSON (${e instanceof Error ? e.message : String(e)}); it was left unchanged.` };
  }
  const servers = isObject(config) ? (config.mcpServers ?? {}) : undefined;
  if (!isObject(config) || !isObject(servers)) {
    return { ok: false, error: `${file} is not a JSON object with an "mcpServers" object; it was left unchanged.` };
  }
  config.mcpServers = { ...servers, [name]: { type: "stdio", ...server } };
  await mkdir(dirname(file), { recursive: true });
  // Keep the file's permissions (it may hold other servers' secrets); a new file is the user's only.
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(config, null, 2) + "\n", { mode });
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return { ok: true, path: file };
}
