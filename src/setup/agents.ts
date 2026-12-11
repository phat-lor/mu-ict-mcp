import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { agents, listInstalledServers, upsertServer, type AgentType } from "add-mcp";
import { stripVTControlCharacters } from "node:util";
import { VERSION } from "../server.ts";
import type { AgentsResponse, ConnectResponse, ConnectResult, ManualSetup } from "./api.ts";
import { OMP_ID, OMP_NAME, ompConnected, ompDetected, ompLinkTarget, ompUpsert } from "./omp.ts";

// MCP registration goes through add-mcp (a pinned dependency). The skill goes through the pinned skills
// CLI run with npx only when the student asks for it: as a dependency it would pull in tar 7, whose
// advisories npm overrides cannot fix for people installing this package. Agent ids are add-mcp 2.6.1's.
const SERVER_NAME = "mu-ict";
const SKILLS_CLI = "skills@1.10.1";
const SKILL_DIR = fileURLToPath(new URL("../../skills/mu-ict", import.meta.url));

/** skills ids where they differ from add-mcp's; null = the agent has no skill folder. */
const SKILL_AGENT: Record<string, string | null> = {
  "claude-desktop": null, mcporter: null, mastracode: null,
  hermes: "hermes-agent", vscode: "github-copilot", "github-copilot-cli": "github-copilot", "grok-build": "grok",
  "cline-cli": "cline", "factory-droid": "droid", "kilo-code": "kilo", "kimi-code": "kimi-code-cli",
  [OMP_ID]: null, // the skills library does not know OMP's skill folder
};

/** add-mcp writes Zed's config under Application Support on macOS, but Zed reads ~/.config/zed there. */
const zedIsManual = process.platform === "darwin";

function supportedAgents(): AgentType[] {
  return (Object.keys(agents) as AgentType[]).filter((id) => !(zedIsManual && id === "zed"));
}

/**
 * The command AI tools launch. An installed package (anywhere under node_modules: the npx cache,
 * a global npm install, pnpm/bun stores and dlx caches) is the pinned package through npx: those
 * paths, and the versioned node binary process.execPath resolves to, go away on an upgrade or a
 * cache clean. A local checkout is this node and this CLI.
 */
export function serverCommand(cli = process.argv[1]): { command: string; args: string[] } {
  // Setup runs from the same CLI entry the tools will launch. Resolve links first: `npx <local folder>`
  // puts a symlink to the checkout in the npx cache, and that package is not on the npm registry.
  const real = realpathSync(cli);
  if (real.split(sep).includes("node_modules")) return { command: "npx", args: ["-y", `mu-ict-mcp@${VERSION}`, "serve"] };
  return { command: process.execPath, args: [real, "serve"] };
}

function restartHint(id: string): string {
  if (id === "claude-desktop") return "Fully quit Claude Desktop, then open it again.";
  if (id === "hermes") return "In Hermes Agent, run /reload mcp.";
  if (id === OMP_ID) return "Start a new omp session.";
  return "Start a new session or reload the window.";
}

/** Where to paste, as the student would type it (the snippet's own paths stay absolute: clients do not expand ~). */
const homePath = (...parts: string[]) => join("~", ...parts);

function manualSetups(ompTarget: string | undefined): ManualSetup[] {
  const server = { [SERVER_NAME]: serverCommand() };
  const manual: ManualSetup[] = [
    { client: "LM Studio", path: homePath(".lmstudio", "mcp.json"), snippet: JSON.stringify({ mcpServers: server }, null, 2) },
  ];
  if (ompTarget) {
    // Linked config (a setup curated elsewhere): the student adds the entry to the real file.
    manual.push({ client: OMP_NAME, path: ompTarget, snippet: `"${SERVER_NAME}": ${JSON.stringify({ type: "stdio", ...server[SERVER_NAME] }, null, 2)}` });
  }
  if (zedIsManual) {
    // A key to merge into the existing settings object, not a whole file.
    const snippet = `"context_servers": ${JSON.stringify({ [SERVER_NAME]: { source: "custom", ...server[SERVER_NAME] } }, null, 2)}`;
    manual.unshift({ client: "Zed", path: homePath(".config", "zed", "settings.json"), snippet });
  }
  return manual;
}

export async function listAgents(): Promise<AgentsResponse> {
  const installed = await listInstalledServers({ global: true }); // detected agents only
  const found = new Map(installed.map((a) => [a.agentType, a.servers.some((s) => s.serverName === SERVER_NAME)]));
  // A linked OMP config is never written through, so OMP is then only a manual setup, not a tool to connect.
  const ompTarget = ompLinkTarget();
  return {
    agents: [
      ...supportedAgents().map((id) => ({ id, name: agents[id].displayName, detected: found.has(id), connected: found.get(id) ?? false })),
      ...(ompTarget ? [] : [{ id: OMP_ID, name: OMP_NAME, detected: ompDetected(), connected: ompConnected(SERVER_NAME) }]),
    ],
    manual: manualSetups(ompTarget),
  };
}

/** Runs `npx <args>` and reports success and the (colour-free) output. Injected in tests. */
export type SkillsRunner = (args: string[]) => Promise<{ ok: boolean; output: string }>;

/**
 * How to run npx without a shell. On Windows npx is a .cmd file, which only runs through cmd.exe, and
 * cmd.exe would act on & ^ % in the skill path (a user name may contain them); run npm's npx-cli.js
 * with this node instead. undefined when Windows has no npm next to node.
 */
export function npxCommand(args: string[], platform = process.platform, node = process.execPath): { file: string; args: string[] } | undefined {
  if (platform !== "win32") return { file: "npx", args };
  const cli = join(dirname(node), "node_modules", "npm", "bin", "npx-cli.js");
  return existsSync(cli) ? { file: node, args: [cli, ...args] } : undefined;
}

export const runNpx: SkillsRunner = (args) => {
  const npx = npxCommand(args);
  if (!npx) return Promise.resolve({ ok: false, output: `npm was not found next to ${process.execPath}, so the skill could not be installed. Run: npx ${args.join(" ")}` });
  return new Promise((resolve) => {
    execFile(npx.file, npx.args, {
      timeout: 180_000,
      // skills sends anonymous usage telemetry unless told not to (its README); setup never shares usage.
      env: { ...process.env, DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" },
    }, (error, stdout, stderr) => resolve({ ok: !error, output: stripVTControlCharacters(`${stdout}${stderr}` || (error?.message ?? "")).trim() }));
  });
};

/** The exact npx arguments that install the mu-ict skill globally for these skills-CLI agent ids. */
export function skillInstallArgs(skillAgents: string[]): string[] {
  return ["-y", SKILLS_CLI, "add", SKILL_DIR, "--skill", "mu-ict", "-g", "-y", ...skillAgents.flatMap((a) => ["-a", a])];
}

export async function connectAgents(ids: string[], skill: boolean, runSkills: SkillsRunner = runNpx): Promise<ConnectResponse> {
  const known = new Set<string>([...supportedAgents(), OMP_ID]);
  const server = serverCommand();
  const results: ConnectResult[] = await Promise.all(ids.map(async (id): Promise<ConnectResult> => {
    if (!known.has(id)) return { agent: id, name: id, ok: false, error: "Not an AI tool this setup can connect." };
    const name = id === OMP_ID ? OMP_NAME : agents[id as AgentType].displayName;
    // One tool's failure is that tool's result: it must not hide what happened to the others.
    try {
      if (id === OMP_ID) {
        const r = await ompUpsert(SERVER_NAME, server);
        return r.ok ? { agent: id, name, ok: true, path: r.path, restartHint: restartHint(id) } : { agent: id, name, ok: false, error: r.error };
      }
      const r = upsertServer(id, SERVER_NAME, server);
      return r.success
        ? { agent: id, name, ok: true, path: r.path, restartHint: restartHint(id) }
        : { agent: id, name, ok: false, error: r.error ?? "Could not write its config file." };
    } catch (e) {
      return { agent: id, name, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }));
  if (!skill) return { results };

  const skillAgents = [...new Set(ids.filter((id) => known.has(id)).map((id) => (id in SKILL_AGENT ? SKILL_AGENT[id] : id)))].filter((a) => a !== null);
  if (!skillAgents.length) return { results, skill: { ok: false, error: "None of these tools reads agent skills." } };
  const r = await runSkills(skillInstallArgs(skillAgents));
  return { results, skill: r.ok ? { ok: true } : { ok: false, error: r.output.split("\n").slice(-5).join("\n") || "The skills installer failed." } };
}
