import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { SetupAppOptions } from "../src/setup/server.ts";

// Config goes to a temp dir; set before config.ts is imported (it reads the env at load).
const configDir = await mkdtemp(join(tmpdir(), "mu-ict-setup-"));
process.env.MU_ICT_CONFIG_DIR = configDir;
const { createSetupApp } = await import("../src/setup/server.ts");
const { classifyFailure, setAdvanced, setServices, testAndSaveAccount } = await import("../src/setup/actions.ts");
const { loadConfig } = await import("../src/config.ts");
const { AccountEvent } = await import("../src/setup/api.ts");

const TOKEN = "test-token";
const HOST = "127.0.0.1:4000";
const PASSWORD = "correct";

// A mock AD FS (form login, SSO cookie, form_post) and relying parties that each end one way.
let idp: Server, sp: Server, idpOrigin = "", spOrigin = "";
const ssoValid = new Set<string>();
const html = (res: ServerResponse, body: string, headers: Record<string, string> = {}) =>
  res.writeHead(200, { "content-type": "text/html", ...headers }).end(body);
async function form(req: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return new URLSearchParams(body);
}
const loginPage = (rp: string, error = "") =>
  `<form method="post" action="/adfs/oauth2/authorize?rp=${rp}"><input name="UserName" /><input name="Password" type="password" /></form><span id="errorText">${error}</span>`;
const autoPost = (rp: string) =>
  `<form method="POST" action="${spOrigin}/${rp}/callback"><input type="hidden" name="code" value="c" /></form>`;

let saves: { username: string; password: string }[] = [];
let forgotten: string[] = [];
const deps = (names: string[], origin = () => spOrigin) => ({
  services: names.map((n) => ({ name: n, origin: origin(), signInUrl: `${origin()}/${n}/signin` })),
  idpOrigin,
  savePassword: async (username: string, password: string) => {
    saves.push({ username, password });
    return { store: "keyring" as const };
  },
  forgetPassword: async (username: string) => {
    forgotten.push(username);
  },
});

// The "slow" relying party holds its sign-in until the test releases it.
let slowStarted: Promise<void>, releaseSlow: () => void, slowGate: Promise<void>, markSlowStarted: () => void;
function resetSlow() {
  slowStarted = new Promise((r) => (markSlowStarted = r));
  slowGate = new Promise((r) => (releaseSlow = r));
}
resetSlow();

before(async () => {
  idp = createServer(async (req, res) => {
    const url = new URL(req.url!, idpOrigin);
    const rp = url.searchParams.get("rp")!;
    if (url.pathname.startsWith("/adfs/portal/updatepassword")) return html(res, "<p>Your password has expired.</p>");
    if (url.pathname === "/adfs/mfa") return html(res, "<p>Enter the code from your authenticator app.</p>");
    if (req.method === "POST") {
      if ((await form(req)).get("Password") !== PASSWORD) return html(res, loginPage(rp, "Incorrect user ID or password."));
      const sso = String(Math.random());
      ssoValid.add(sso);
      return html(res, autoPost(rp), { "set-cookie": `MSISAuth=${sso}; Path=/adfs` });
    }
    const sso = /MSISAuth=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    return html(res, sso && ssoValid.has(sso) ? autoPost(rp) : loginPage(rp));
  });
  sp = createServer(async (req, res) => {
    const [, rp, page] = new URL(req.url!, spOrigin).pathname.split("/");
    if (page === "signin") {
      if (rp === "slow") {
        markSlowStarted();
        await slowGate;
      }
      if (rp === "down") return res.writeHead(503).end("Service Unavailable");
      if (rp === "expired") return res.writeHead(302, { location: `${idpOrigin}/adfs/portal/updatepassword/` }).end();
      if (rp === "mfa") return res.writeHead(302, { location: `${idpOrigin}/adfs/mfa` }).end();
      return res.writeHead(302, { location: `${idpOrigin}/adfs/oauth2/authorize?rp=${rp}` }).end();
    }
    if (page === "callback") return res.writeHead(302, { location: `/${rp}/home` }).end();
    return html(res, `<p>${rp} home</p>`);
  });
  await Promise.all([new Promise<void>((r) => idp.listen(0, "127.0.0.1", r)), new Promise<void>((r) => sp.listen(0, "127.0.0.1", r))]);
  idpOrigin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  spOrigin = `http://127.0.0.1:${(sp.address() as AddressInfo).port}`;
});
after(async () => {
  idp.close();
  sp.close();
  await rm(configDir, { recursive: true, force: true });
});

function app(services = ["a", "b"], extra: Partial<SetupAppOptions> = {}) {
  return createSetupApp({
    token: TOKEN,
    onActivity: () => {},
    onFinish: () => {},
    testAccount: (u, p, onEvent, signal) => testAndSaveAccount(u, p, onEvent, signal, deps(services)),
    ...extra,
  });
}
const call = (path: string, init: { method?: string; body?: unknown; host?: string; auth?: string | null } = {}) =>
  app().request(`http://${HOST}${path}`, {
    method: init.method ?? "GET",
    headers: {
      host: init.host ?? HOST,
      ...(init.auth === null ? {} : { authorization: init.auth ?? `Bearer ${TOKEN}` }),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });

async function account(services: string[], password: string) {
  const res = await app(services).request(`http://${HOST}/api/account`, {
    method: "POST",
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ username: "u6500000", password }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/x-ndjson/);
  const events = (await res.text()).trim().split("\n").map((l) => AccountEvent.parse(JSON.parse(l)));
  const final = Object.fromEntries(events.flatMap((e) => (e.type === "service" && e.status !== "signing-in" ? [[e.service, e.failure ?? e.status]] : [])));
  return { events, final, done: events.at(-1) };
}

test("API calls without the token, with a wrong token or a foreign Host are refused", async () => {
  assert.equal((await call("/api/state", { auth: null })).status, 403);
  assert.equal((await call("/api/state", { auth: "Bearer nope-token" })).status, 403);
  assert.equal((await call("/api/state", { host: "evil.example:4000" })).status, 403);
  const foreignPage = await call("/", { host: "evil.example:4000", auth: null });
  assert.equal(foreignPage.status, 403);
  assert.match(foreignPage.headers.get("content-type") ?? "", /^text\/plain/);
  assert.match(await foreignPage.text(), /127\.0\.0\.1 link printed in the terminal/);
  // The same page retyped as localhost, or reached through an SSH forward on another local port.
  assert.equal((await call("/api/state", { host: "localhost:4000" })).status, 200);
  assert.equal((await call("/api/state", { host: "127.0.0.1:52000" })).status, 200);
  assert.equal((await call("/api/state", { host: "127.0.0.1.evil.example:4000" })).status, 403);
  const ok = await call("/api/state");
  assert.equal(ok.status, 200);
  const state = await ok.json();
  assert.equal(state.configDir, configDir);
  assert.ok(state.actions.some((a: { availability: string }) => a.availability === "locked"));
});

test("advanced switches: defaults on, listed in state, saved by POST /api/advanced", async () => {
  const { loadConfig, advancedEnabled } = await import("../src/config.ts");
  const { SetupState } = await import("../src/setup/api.ts");
  assert.equal(advancedEnabled({ services: {} }, "moodle"), true);
  assert.equal(advancedEnabled({ services: {} }, "public"), true);
  assert.equal(advancedEnabled({ services: {}, advanced: { moodle: false } }, "public"), true);

  const state = async () => SetupState.parse(await (await call("/api/state")).json());
  const before = await state();
  assert.deepEqual(
    before.advanced.map(({ id, service, enabled }) => ({ id, service, enabled })),
    [
      { id: "moodle", service: "mycourses", enabled: true },
      { id: "public", service: null, enabled: true },
    ],
  );
  assert.equal(before.advanced[0].label, "Let your AI call any MyCourses function");
  assert.equal(before.advanced[1].label, "Public faculty sites");
  assert.ok(!before.advanced.some((a) => /page/i.test(a.label)), "no ICT app page switch");

  const res = await call("/api/advanced", { method: "POST", body: { advanced: { moodle: false, pages: true } } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual((await state()).advanced.map((a) => [a.id, a.enabled]), [["moodle", false], ["public", true]]);
  assert.deepEqual((await loadConfig()).advanced, { moodle: false }, "unknown ids are ignored");

  await call("/api/advanced", { method: "POST", body: { advanced: { moodle: true, public: false } } });
  assert.deepEqual((await loadConfig()).advanced, { moodle: true, public: false });
  assert.equal((await call("/api/advanced", { method: "POST", body: { advanced: { moodle: "yes" } } })).status, 400);
  assert.equal((await call("/api/advanced", { method: "POST", auth: null, body: { advanced: { moodle: false } } })).status, 403);
  await call("/api/advanced", { method: "POST", body: { advanced: { public: true } } });
});

test("pages carry strict security headers and assets cannot escape the build folder", async () => {
  const page = await call("/", { auth: null });
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  for (const path of ["/assets/..%2Findex.html", "/assets/%2e%2e%2f%2e%2e%2fpackage.json", "/assets/x.exe"]) {
    assert.equal((await call(path, { auth: null })).status, 404, path);
  }
});

test("invalid request bodies are 400s", async () => {
  assert.equal((await call("/api/account", { method: "POST", body: { username: " ", password: "x" } })).status, 400);
  assert.equal((await call("/api/connect", { method: "POST", body: { agents: [], skill: false } })).status, 400);
});

test("a good password streams each service's sign-in, then saves the account", async () => {
  saves = [];
  const { events, final, done } = await account(["a", "b"], PASSWORD);
  assert.deepEqual(final, { a: "signed-in", b: "signed-in" });
  assert.equal(events.filter((e) => e.type === "service" && e.status === "signing-in").length, 2);
  assert.deepEqual(done, { type: "done", saved: true, store: "keyring" });
  assert.deepEqual(saves, [{ username: "u6500000", password: PASSWORD }]);
  assert.equal(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).username, "u6500000");
});

test("a wrong password is reported per service and nothing is saved", async () => {
  saves = [];
  const { final, done } = await account(["a", "b"], "wrong");
  assert.deepEqual(final, { a: "wrong-password", b: "wrong-password" });
  assert.deepEqual(done, { type: "done", saved: false });
  assert.equal(saves.length, 0);
});

test("each kind of sign-in failure is classified", async () => {
  const { final, done } = await account(["a", "expired", "mfa", "down"], PASSWORD);
  assert.deepEqual(final, { a: "signed-in", expired: "password-expired", mfa: "verification-required", down: "service-down" });
  assert.equal(done?.type === "done" && done.saved, true);

  // Nothing listening: connection refused.
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const deadOrigin = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((r) => closed.close(r));
  const events: unknown[] = [];
  await testAndSaveAccount("u6500000", PASSWORD, (e) => events.push(e), undefined, deps(["gone"], () => deadOrigin));
  assert.deepEqual(events.slice(1), [
    { type: "service", service: "gone", status: "failed", failure: "offline", message: "fetch failed" },
    { type: "done", saved: false },
  ]);
});

test("a TLS or certificate failure is the service's problem, not 'offline'", () => {
  const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
  assert.equal(classifyFailure(fetchFailed("ERR_SSL_WRONG_VERSION_NUMBER")), "service-down");
  assert.equal(classifyFailure(fetchFailed("CERT_HAS_EXPIRED")), "service-down");
  assert.equal(classifyFailure(fetchFailed("ENOTFOUND")), "offline");
  assert.equal(classifyFailure(fetchFailed("ECONNREFUSED")), "offline");
});

test("POST /api/services saves known services, ignores unknown ones and shows in /api/state", async () => {
  const { SetupState } = await import("../src/setup/api.ts");
  const res = await call("/api/services", { method: "POST", body: { services: { "e-payment": false, portal: false, nope: false } } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const config = await loadConfig();
  assert.equal(config.services["e-payment"], false);
  assert.equal(config.services.portal, false);
  assert.equal("nope" in config.services, false, "unknown names are ignored");
  const state = SetupState.parse(await (await call("/api/state")).json());
  const enabled = Object.fromEntries(state.services.map((s) => [s.name, s.enabled]));
  assert.equal(enabled["e-payment"], false);
  assert.equal(enabled.portal, false);
  assert.equal(enabled.myprofile, true);

  assert.equal((await call("/api/services", { method: "POST", auth: null, body: { services: { portal: true } } })).status, 403);
  assert.equal((await call("/api/services", { method: "POST", body: { services: { portal: "on" } } })).status, 400);
  assert.equal((await loadConfig()).services.portal, false, "refused requests change nothing");
  await call("/api/services", { method: "POST", body: { services: { "e-payment": true, portal: true } } });
});

test("quick switch changes made at once are all saved, and the config stays valid", async () => {
  const names = ["portal", "myprofile", "mycourses", "e-registration", "e-payment"];
  const results = await Promise.allSettled([
    ...names.map((n) => setServices({ [n]: false })),
    setAdvanced({ moodle: false }),
    setAdvanced({ public: false }),
  ]);
  assert.deepEqual(results.filter((r) => r.status === "rejected"), []);
  const config = await loadConfig(); // throws on a corrupt file
  for (const n of names) assert.equal(config.services[n], false, n);
  assert.deepEqual(config.advanced, { moodle: false, public: false });
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual((await readdir(configDir)).filter((f) => f.endsWith(".tmp")), [], "no temp files left behind");

  await Promise.all([setServices(Object.fromEntries(names.map((n) => [n, true]))), setAdvanced({ moodle: true, public: true })]);
});

test("GET /api/agents, a valid POST /api/connect and POST /api/finish reach their handlers", async () => {
  const agentsResponse = { agents: [{ id: "cursor", name: "Cursor", detected: true, connected: false }], manual: [] };
  const connected: [string[], boolean][] = [];
  let finished = 0;
  const a = app(["a"], {
    listAgents: async () => agentsResponse,
    connectAgents: async (ids, skill) => {
      connected.push([ids, skill]);
      return { results: [{ agent: "cursor", name: "Cursor", ok: true, path: "/x/mcp.json", restartHint: "Reload." }] };
    },
    onFinish: () => void finished++,
  });
  const req = (path: string, method = "GET", body?: unknown) =>
    a.request(`http://${HOST}${path}`, {
      method,
      headers: { host: HOST, authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  assert.deepEqual(await (await req("/api/agents")).json(), agentsResponse);
  const res = await req("/api/connect", "POST", { agents: ["cursor"], skill: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).results[0].ok, true);
  assert.deepEqual(connected, [[["cursor"], true]]);

  assert.deepEqual(await (await req("/api/finish", "POST")).json(), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(finished, 1);
});

test("the built page and its assets are served with their content types", async (t) => {
  const ui = new URL("../dist/ui/", import.meta.url);
  const { existsSync, readdirSync } = await import("node:fs");
  if (!existsSync(new URL("index.html", ui))) return t.skip("dist/ui is not built (npm run build)");
  const page = await call("/", { auth: null });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  const js = readdirSync(new URL("assets/", ui)).find((f) => f.endsWith(".js"))!;
  const asset = await call(`/assets/${js}`, { auth: null });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
});

test("a sign-in test the page walked away from saves nothing", async () => {
  saves = [];
  resetSlow();
  const before = await loadConfig();
  let running!: Promise<void>;
  const a = app(["slow"], { testAccount: (u, p, onEvent, signal) => (running = testAndSaveAccount(u, p, onEvent, signal, deps(["slow"]))) });
  const res = await a.request(`http://${HOST}/api/account`, {
    method: "POST",
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ username: "u6500001", password: PASSWORD }),
  });
  await slowStarted;
  await res.body!.cancel(); // the tab closed
  releaseSlow();
  await running;
  assert.deepEqual(saves, []);
  assert.deepEqual(await loadConfig(), before);

  // Setup ending (Enter for the terminal) abandons it the same way.
  resetSlow();
  const closing = new AbortController();
  const b = app(["slow"], { closing: closing.signal, testAccount: (u, p, onEvent, signal) => (running = testAndSaveAccount(u, p, onEvent, signal, deps(["slow"]))) });
  const res2 = await b.request(`http://${HOST}/api/account`, {
    method: "POST",
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ username: "u6500001", password: PASSWORD }),
  });
  await slowStarted;
  closing.abort();
  releaseSlow();
  const lines = (await res2.text()).trim().split("\n").map((l) => JSON.parse(l));
  await running;
  assert.deepEqual(lines.at(-1), { type: "done", saved: false });
  assert.deepEqual(saves, []);
  assert.deepEqual(await loadConfig(), before);
});

test("switches changed while the sign-in runs are kept when the account is saved", async () => {
  saves = [];
  resetSlow();
  const a = app(["slow"]);
  const pending = a.request(`http://${HOST}/api/account`, {
    method: "POST",
    headers: { host: HOST, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ username: "u6500000", password: PASSWORD }),
  });
  await slowStarted;
  await call("/api/services", { method: "POST", body: { services: { portal: false } } });
  await call("/api/advanced", { method: "POST", body: { advanced: { moodle: false } } });
  releaseSlow();
  const lines = (await (await pending).text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).saved, true);
  const config = await loadConfig();
  assert.equal(config.username, "u6500000");
  assert.equal(config.services.portal, false);
  assert.equal(config.advanced?.moodle, false);
  await setServices({ portal: true });
  await setAdvanced({ moodle: true });
});

test("a new username forgets the old password only after the new one is saved", async () => {
  const { saveConfig } = await import("../src/config.ts");
  await saveConfig({ ...(await loadConfig()), username: "u6500000", credentialStore: "keyring" });
  const order: string[] = [];
  const failing = {
    ...deps(["a"]),
    savePassword: async () => {
      order.push("save");
      throw new Error("EACCES: permission denied");
    },
    forgetPassword: async (u: string) => void order.push(`forget ${u}`),
  };
  await assert.rejects(testAndSaveAccount("u6500002", PASSWORD, () => {}, undefined, failing), /EACCES/);
  assert.deepEqual(order, ["save"], "the old account's password is kept when the new one cannot be saved");
  assert.equal((await loadConfig()).username, "u6500000");

  order.length = 0;
  const working = {
    ...deps(["a"]),
    savePassword: async () => (order.push("save"), { store: "keyring" as const }),
    forgetPassword: async (u: string) => void order.push(`forget ${u}`),
  };
  await testAndSaveAccount("u6500002", PASSWORD, () => {}, undefined, working);
  assert.deepEqual(order, ["save", "forget u6500000"]);
  assert.equal((await loadConfig()).username, "u6500002");
});
