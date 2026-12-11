import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import envPaths from "env-paths";
import { z } from "zod";

/** Per-user config directory (XDG on Linux, Application Support on macOS, %APPDATA% on Windows). */
export const CONFIG_DIR = process.env.MU_ICT_CONFIG_DIR ?? envPaths("mu-ict-mcp", { suffix: "" }).config;
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

const ConfigSchema = z.object({
  username: z.string().min(1).optional(),
  /** Where the password lives; absent until setup has saved one. */
  credentialStore: z.enum(["keyring", "file"]).optional(),
  /** Services the agent may use. A service missing here is enabled. */
  services: z.record(z.string(), z.boolean()).default({}),
  /** Advanced switches (ADVANCED below). A switch missing here has its default. */
  advanced: z.object({ moodle: z.boolean().optional(), public: z.boolean().optional() }).optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(CONFIG_FILE, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return ConfigSchema.parse({});
    throw e;
  }
  return ConfigSchema.parse(JSON.parse(raw));
}

export async function saveConfig(config: Config): Promise<void> {
  await writePrivateFile(CONFIG_FILE, JSON.stringify(ConfigSchema.parse(config), null, 2) + "\n");
}

let configQueue: Promise<unknown> = Promise.resolve();

/**
 * Run fn after every earlier call in this process has settled. Every load-modify-save of
 * config.json goes through here, so two quick changes cannot overwrite each other.
 */
export function withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = configQueue.then(() => fn());
  configQueue = run.catch(() => {});
  return run;
}

/** Load config.json, apply change and save the result, in turn with every other update. */
export function updateConfig(change: (config: Config) => Config): Promise<void> {
  return withConfigLock(async () => saveConfig(change(await loadConfig())));
}

export function serviceEnabled(config: Config, name: string): boolean {
  return config.services[name] ?? true;
}

/**
 * Advanced switches shown in setup. Each id is the catalog platform it gates: off hides every
 * `<id>.*` operation from mu_search and makes mu_call and mu_describe refuse it.
 */
export const ADVANCED = [
  {
    id: "moodle",
    label: "Let your AI call any MyCourses function",
    description: "Reads only. Every MyCourses web-service function your account may use, beyond the built-in MyCourses answers.",
    /** The service the switch needs: while it is off, so is the switch's effect. */
    service: "mycourses",
    default: true,
  },
  {
    id: "public",
    label: "Public faculty sites",
    description: "Staff contacts, lecturer profiles, study plans, internships, events and faculty website search. No sign-in needed.",
    service: null,
    default: true,
  },
] as const;
export type AdvancedId = (typeof ADVANCED)[number]["id"];

export function advancedEnabled(config: Config, id: AdvancedId): boolean {
  return config.advanced?.[id] ?? ADVANCED.find((a) => a.id === id)!.default;
}

/**
 * Write a file readable only by the current user (0600 in a 0700 directory), atomically.
 * On Windows the mode bits are ignored; the file inherits the user profile's ACL.
 */
export async function writePrivateFile(path: string, content: string): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // A temp name per write: two writes of one file must never rename each other's temp file.
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { mode: 0o600 });
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
