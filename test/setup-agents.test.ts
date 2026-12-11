import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

// add-mcp and skills resolve every config path from the home directory and these variables when
// they load; point them all at a temp home first so the real user's AI tool configs are never touched.
const home = await mkdtemp(join(tmpdir(), "mu-ict-home-"));
process.env.HOME = process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.env.XDG_STATE_HOME = join(home, ".local", "state");
process.env.APPDATA = join(home, "AppData", "Roaming");
process.env.LOCALAPPDATA = join(home, "AppData", "Local");
for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "GROK_HOME", "HERMES_HOME", "JUNIE_HOME", "KIMI_CODE_HOME", "PI_CODING_AGENT_DIR", "CLINE_DIR", "AUTOHAND_HOME", "REASONIX_HOME", "SARVAM_HOME", "VIBE_HOME"]) {
  delete process.env[k];
}
process.env.MU_ICT_CONFIG_DIR = join(home, "mu-ict");
// Detection also looks at PATH (e.g. the omp binary): keep only Node's own directory.
process.env.PATH = dirname(process.execPath);
const { connectAgents, listAgents, serverCommand, skillInstallArgs } = await import("../src/setup/agents.ts");

after(() => rm(home, { recursive: true, force: true }));

test("in an empty home nothing is detected or connected, and manual setups use the server command", async () => {
  const { agents, manual } = await listAgents();
  assert.ok(agents.length > 20);
  assert.deepEqual(agents.filter((a) => a.detected || a.connected), []);
  assert.equal(agents.some((a) => a.id === "zed"), process.platform !== "darwin");
  const lm = manual.find((m) => m.client === "LM Studio")!;
  assert.equal(lm.path, join("~", ".lmstudio", "mcp.json"));
  assert.deepEqual(JSON.parse(lm.snippet), { mcpServers: { "mu-ict": serverCommand() } });
  if (process.platform === "darwin") {
    const zed = manual.find((m) => m.client === "Zed")!;
    assert.equal(zed.path, join("~", ".config", "zed", "settings.json"));
    assert.deepEqual(JSON.parse(`{${zed.snippet}}`), { context_servers: { "mu-ict": { source: "custom", ...serverCommand() } } });
  }
});

test("connecting writes Claude Code's and Cursor's config and installs the skill through the pinned skills CLI", async () => {
  // add-mcp detects Claude Code by its ~/.claude folder, which a real install always has.
  await mkdir(join(home, ".claude"), { recursive: true });
  const calls: string[][] = [];
  const { results, skill } = await connectAgents(["claude-code", "cursor", "no-such-tool"], true, async (args) => (calls.push(args), { ok: true, output: "" }));
  const [claude, cursor, unknown] = results;
  assert.deepEqual([claude.ok, cursor.ok, unknown.ok], [true, true, false]);
  assert.equal(claude.path, join(home, ".claude.json"));
  assert.equal(cursor.path, join(home, ".cursor", "mcp.json"));
  for (const r of [claude, cursor]) {
    const config = JSON.parse(await readFile(r.path!, "utf8"));
    assert.deepEqual(
      { command: config.mcpServers["mu-ict"].command, args: config.mcpServers["mu-ict"].args },
      serverCommand(),
    );
    assert.ok(r.restartHint);
  }
  assert.deepEqual(skill, { ok: true });
  // One npx run for the tools that read skills; the unknown id is left out.
  assert.deepEqual(calls, [skillInstallArgs(["claude-code", "cursor"])]);
  assert.deepEqual(calls[0].slice(0, 3), ["-y", "skills@1.10.1", "add"]);
  assert.ok(existsSync(join(calls[0][3], "SKILL.md")), "the skill folder passed to the CLI exists");

  const after = await listAgents();
  assert.deepEqual(
    after.agents.filter((a) => a.connected).map((a) => a.id),
    ["claude-code", "cursor"],
  );
});

test("the server command runs this CLI with this node outside the npx cache", () => {
  assert.deepEqual(serverCommand(), { command: process.execPath, args: [process.argv[1], "serve"] });
});

test("a CLI reached through an npx symlink to a checkout is registered by its real path, not as an npm package", async () => {
  const { mkdirSync, symlinkSync, writeFileSync, realpathSync } = await import("node:fs");
  const root = await mkdtemp(join(tmpdir(), "mu-ict-npx-"));
  const checkout = join(root, "checkout", "dist");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, "cli.js"), "");
  const cache = join(root, ".npm", "_npx", "abc123", "node_modules");
  mkdirSync(cache, { recursive: true });
  symlinkSync(join(root, "checkout"), join(cache, "mu-ict-mcp"));
  assert.deepEqual(serverCommand(join(cache, "mu-ict-mcp", "dist", "cli.js")), {
    command: process.execPath,
    args: [realpathSync(join(checkout, "cli.js")), "serve"],
  });

  const published = join(root, ".npm", "_npx", "def456", "node_modules", "mu-ict-mcp", "dist");
  mkdirSync(published, { recursive: true });
  writeFileSync(join(published, "cli.js"), "");
  assert.equal(serverCommand(join(published, "cli.js")).command, "npx");
});

test("installed packages (global npm, pnpm, bunx) are registered through pinned npx, never a versioned node path", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const root = await mkdtemp(join(tmpdir(), "mu-ict-installs-"));
  for (const dir of [
    ["opt", "homebrew", "lib", "node_modules", "mu-ict-mcp", "dist"], // npm i -g
    ["pnpm", "dlx", "abc", "node_modules", ".pnpm", "mu-ict-mcp@0.1.0", "node_modules", "mu-ict-mcp", "dist"],
    ["bunx-501-mu-ict-mcp@latest", "node_modules", "mu-ict-mcp", "dist"],
  ]) {
    const d = join(root, ...dir);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "cli.js"), "");
    const cmd = serverCommand(join(d, "cli.js"));
    assert.equal(cmd.command, "npx", d);
    assert.deepEqual(cmd.args.slice(-1), ["serve"]);
    assert.match(cmd.args[1], /^mu-ict-mcp@\d/);
  }
});

test("npx runs without a shell; on Windows through npm's npx-cli.js next to node", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { npxCommand } = await import("../src/setup/agents.ts");
  const skillPath = "C:\\Users\\R&D %USERNAME%\\skills\\mu-ict";
  assert.deepEqual(npxCommand(["-y", "x", skillPath], "darwin"), { file: "npx", args: ["-y", "x", skillPath] });
  const nodeDir = await mkdtemp(join(tmpdir(), "mu-ict-node-"));
  const node = join(nodeDir, "node.exe");
  assert.equal(npxCommand(["x"], "win32", node), undefined, "no npm next to node: nothing is run");
  mkdirSync(join(nodeDir, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"), "");
  assert.deepEqual(npxCommand(["-y", "x", skillPath], "win32", node), {
    file: node,
    args: [join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"), "-y", "x", skillPath], // passed as-is: no cmd.exe to split it
  });
});

test("one AI tool whose config cannot be written does not hide the others' results", async () => {
  await mkdir(join(home, ".omp", "agent"), { recursive: true });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(home, ".omp", "agent", "mcp.json"), "null");
  const { results } = await connectAgents(["omp", "cursor"], false);
  assert.deepEqual(results.map((r) => [r.agent, r.ok]), [["omp", false], ["cursor", true]]);
  assert.match(results[0].error ?? "", /not a JSON object/);
});

test("a failed skills install is reported with the end of its output, and tools without skill folders never run it", async () => {
  const failing = await connectAgents(["claude-code"], true, async () => ({ ok: false, output: "line 1\nline 2\nnetwork unreachable" }));
  assert.deepEqual(failing.skill, { ok: false, error: "line 1\nline 2\nnetwork unreachable" });
  let ran = false;
  const none = await connectAgents(["claude-desktop"], true, async () => ((ran = true), { ok: true, output: "" }));
  assert.equal(ran, false);
  assert.equal(none.skill?.ok, false);
});

test("OMP with a linked config is offered only as a manual setup, not as a tool to connect", async () => {
  const { symlinkSync, writeFileSync, realpathSync } = await import("node:fs");
  const config = join(home, ".omp", "agent", "mcp.json");
  const curated = join(home, "dotfiles", "omp-mcp.json");
  await mkdir(dirname(curated), { recursive: true });
  writeFileSync(curated, "{}");
  await rm(config, { force: true });
  await mkdir(dirname(config), { recursive: true });
  symlinkSync(curated, config);
  try {
    const { agents, manual } = await listAgents();
    assert.equal(agents.some((a) => a.id === "omp"), false);
    const omp = manual.filter((m) => m.client === "OMP (oh-my-pi)");
    assert.deepEqual(omp.map((m) => m.path), [realpathSync(curated)]);
  } finally {
    await rm(config, { force: true });
  }
  // With a real config again, OMP is back in the connectable list and out of the manual card.
  const { agents, manual } = await listAgents();
  assert.equal(agents.filter((a) => a.id === "omp").length, 1);
  assert.equal(manual.some((m) => m.client === "OMP (oh-my-pi)"), false);
});
