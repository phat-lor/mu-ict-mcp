import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Moodle } from "../src/auth/moodle.ts";
import type { MuSession } from "../src/auth/sso.ts";

const root = await mkdtemp(join(tmpdir(), "mu-test-config-"));
process.env.MU_ICT_CONFIG_DIR = root;
after(() => rm(root, { recursive: true, force: true }));
const { testAndSaveAccount } = await import("../src/setup/actions.ts");
const { createSetupApp } = await import("../src/setup/server.ts");
const { CREDENTIALS_FILE, savePassword } = await import("../src/credentials.ts");

test("service sign-in returning its login page does not save the account", async t => {
  let saves = 0;
  const origin = "https://example.test";
  t.mock.method(globalThis, "fetch", async () => new Response("Please Log In"));
  const services = [{ name: "myprofile", origin, signInUrl: origin + "/login",
    isSignedOutPage: (p: { body: string }) => p.body.includes("Please Log In") }];
  const events: unknown[] = [];
  await testAndSaveAccount("fixture", "synthetic", e => events.push(e), undefined, {
    services, savePassword: async () => { saves++; return { store: "keyring" }; }, forgetPassword: async () => {},
  });
  assert.equal(saves, 0);
  assert.deepEqual(events.at(-1), { type: "done", saved: false });
});

test("HTTP failures with ordinary JSON are errors", async t => {
  const session = { service: () => ({ origin: "https://example.test" }) } as unknown as MuSession;
  const moodle = new Moodle(session);
  t.mock.method(moodle, "token", async () => "synthetic");
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: "maintenance" }, { status: 503 }));
  await assert.rejects(moodle.call("fixture"), /HTTP 503/);
});

test("a successful keyring write cannot be reclassified as keyring failure on cleanup", async () => {
  await mkdir(CREDENTIALS_FILE);
  const keyring = () => ({ setPassword() {}, getPassword: () => "synthetic", deletePassword: () => true });
  await assert.rejects(savePassword("fixture", "synthetic", keyring), /cleanup|remove previous/i);
});

test("the setup API persists service choices and serves its UI when built", async () => {
  const app = createSetupApp({ token: "fixture", onActivity() {}, onFinish() {} });
  const headers = { host: "localhost:5000", authorization: "Bearer fixture", "content-type": "application/json" };
  const request = (path: string, init = {}) => app.request("http://localhost:5000" + path, { headers, ...init });
  assert.equal((await request("/api/services", { method: "POST", body: JSON.stringify({ services: { portal: false } }) })).status, 200);
  const state = await (await request("/api/state")).json();
  assert.equal(state.services.find((s: { name: string }) => s.name === "portal").enabled, false);
  const page = await request("/");
  assert.equal(page.status, 200);
  const assets = [...(await page.text()).matchAll(/(?:href|src)="(?:\.\/)?(\/?assets\/[^"]+)"/g)];
  assert.ok(assets.length > 0);
  for (const [, path] of assets) assert.equal((await request("/" + path.replace(/^\//, ""))).status, 200);
});

test("simultaneous token expiry shares a single replacement launch", async t => {
  const origin = "https://example.test";
  let launches = 0;
  const session = {
    service: () => ({ origin }),
    signIn: async () => {},
    async navigate(_service: string, url: string) {
      const passport = new URL(url).searchParams.get("passport");
      const sig = createHash("md5").update(origin + passport).digest("hex");
      return { url: "moodlemobile://token=" + Buffer.from(sig + ":::fixture-" + ++launches).toString("base64") };
    },
  } as unknown as MuSession;
  const moodle = new Moodle(session);
  t.mock.method(globalThis, "fetch", async (_url: URL, init: { body: URLSearchParams }) =>
    init.body.get("wstoken") === "fixture-1"
      ? Response.json({ exception: "expired", errorcode: "invalidtoken" })
      : Response.json({ ok: true }));
  assert.deepEqual(await Promise.all([moodle.call("a"), moodle.call("b")]), [{ ok: true }, { ok: true }]);
  assert.equal(launches, 2);
});
