import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ompConfigPath, ompConnected, ompDetected, ompLinkTarget, ompUpsert } from "../src/setup/omp.ts";

const server = { command: "/usr/bin/node", args: ["/opt/mu-ict-mcp/dist/cli.js", "serve"] };
const home = () => mkdtempSync(join(tmpdir(), "omp-home-"));

test("OMP is detected from its agent directory or from omp on PATH, not otherwise", () => {
  const h = home();
  const emptyPath = mkdtempSync(join(tmpdir(), "omp-path-"));
  assert.equal(ompDetected({ home: h, path: emptyPath }), false);
  writeFileSync(join(emptyPath, "omp"), "");
  assert.equal(ompDetected({ home: h, path: emptyPath }), true);
  mkdirSync(join(h, ".omp", "agent"), { recursive: true });
  assert.equal(ompDetected({ home: h, path: "" }), true);
});

test("connecting creates the config when missing and keeps every other server and key", async () => {
  const h = home();
  assert.deepEqual(await ompUpsert("mu-ict", server, h), { ok: true, path: ompConfigPath(h) });
  assert.deepEqual(JSON.parse(readFileSync(ompConfigPath(h), "utf8")), { mcpServers: { "mu-ict": { type: "stdio", ...server } } });

  writeFileSync(ompConfigPath(h), JSON.stringify({ other: 1, mcpServers: { git: { type: "stdio", command: "git-mcp", args: [] } } }));
  assert.equal((await ompUpsert("mu-ict", server, h)).ok, true);
  const config = JSON.parse(readFileSync(ompConfigPath(h), "utf8"));
  assert.equal(config.other, 1);
  assert.deepEqual(Object.keys(config.mcpServers), ["git", "mu-ict"]);
  assert.equal(ompConnected("mu-ict", h), true);
});

test("a symlinked config (curated elsewhere) is never written through", async () => {
  const h = home();
  const curated = join(h, "curated.json");
  const original = JSON.stringify({ mcpServers: { git: { type: "stdio", command: "git-mcp", args: [] } } });
  writeFileSync(curated, original);
  mkdirSync(join(h, ".omp", "agent"), { recursive: true });
  symlinkSync(curated, ompConfigPath(h));

  assert.equal(ompLinkTarget(h)?.endsWith("curated.json"), true);
  const r = await ompUpsert("mu-ict", server, h);
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /link to .*curated\.json/);
  assert.equal(readFileSync(curated, "utf8"), original);
  assert.equal(ompConnected("mu-ict", h), false);
});

test("an unreadable config is reported and left unchanged", async () => {
  const h = home();
  mkdirSync(join(h, ".omp", "agent"), { recursive: true });
  writeFileSync(ompConfigPath(h), "{ not json");
  const r = await ompUpsert("mu-ict", server, h);
  assert.equal(r.ok, false);
  assert.equal(readFileSync(ompConfigPath(h), "utf8"), "{ not json");
});

test("connecting keeps the config's permissions (it may hold other servers' secrets); a new one is user-only", async () => {
  if (process.platform === "win32") return;
  const { chmodSync, statSync } = await import("node:fs");
  const h = home();
  mkdirSync(join(h, ".omp", "agent"), { recursive: true });
  writeFileSync(ompConfigPath(h), JSON.stringify({ mcpServers: { api: { type: "stdio", command: "api-mcp", args: [], env: { API_KEY: "k" } } } }));
  chmodSync(ompConfigPath(h), 0o600);
  assert.equal((await ompUpsert("mu-ict", server, h)).ok, true);
  assert.equal(statSync(ompConfigPath(h)).mode & 0o777, 0o600);

  const fresh = home();
  assert.equal((await ompUpsert("mu-ict", server, fresh)).ok, true);
  assert.equal(statSync(ompConfigPath(fresh)).mode & 0o777, 0o600);
});

test("a config that is not a JSON object (or whose mcpServers is not one) is reported and left unchanged", async () => {
  for (const content of ["[]", "null", "3", '{"mcpServers":[]}', '{"mcpServers":"x"}']) {
    const h = home();
    mkdirSync(join(h, ".omp", "agent"), { recursive: true });
    writeFileSync(ompConfigPath(h), content);
    const r = await ompUpsert("mu-ict", server, h);
    assert.equal(r.ok, false, content);
    assert.equal(readFileSync(ompConfigPath(h), "utf8"), content);
  }
  const h = home();
  mkdirSync(join(h, ".omp", "agent"), { recursive: true });
  writeFileSync(ompConfigPath(h), '{"mcpServers":null}');
  assert.equal((await ompUpsert("mu-ict", server, h)).ok, true, "a null mcpServers is an empty one");
});

test("an agent directory that is a symlink (dotfiles) is never written through either", async () => {
  const h = home();
  const dotfiles = join(h, "dotfiles", "omp-agent");
  mkdirSync(dotfiles, { recursive: true });
  const original = JSON.stringify({ mcpServers: { git: { type: "stdio", command: "git-mcp", args: [] } } });
  writeFileSync(join(dotfiles, "mcp.json"), original);
  mkdirSync(join(h, ".omp"), { recursive: true });
  symlinkSync(dotfiles, join(h, ".omp", "agent"));

  assert.equal(ompLinkTarget(h)?.endsWith(join("dotfiles", "omp-agent", "mcp.json")), true);
  const r = await ompUpsert("mu-ict", server, h);
  assert.equal(r.ok, false);
  assert.equal(readFileSync(join(dotfiles, "mcp.json"), "utf8"), original);

  // A plain home with a real agent directory is not mistaken for a link.
  const plain = home();
  mkdirSync(join(plain, ".omp", "agent"), { recursive: true });
  assert.equal(ompLinkTarget(plain), undefined);
});
