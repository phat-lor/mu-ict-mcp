import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { after, test } from "node:test";
import { render } from "ink-testing-library";
import { createElement as h } from "react";
import type { AccountEvent, AgentsResponse, ConnectResponse } from "../src/setup/api.ts";

// Nothing here touches the network, the keyring or AI tool configs: every action is a fake.
const dir = await mkdtemp(join(tmpdir(), "mu-ict-term-"));
process.env.MU_ICT_CONFIG_DIR = dir;
const { Wizard } = await import("../src/setup/terminal.ts");
type WizardDeps = NonNullable<Parameters<typeof Wizard>[0]["deps"]>;
after(() => rm(dir, { recursive: true, force: true }));

const NAMES = ["portal", "myprofile", "mycourses", "course-evaluation", "subject-selection", "e-registration", "e-payment"];
const ENTER = "\r";
const DOWN = "\u001B[B";
const UP = "\u001B[A";

function fakes(over: Partial<WizardDeps> & { events?: AccountEvent[] } = {}) {
  const calls = {
    signIn: [] as string[][],
    services: [] as Record<string, boolean>[],
    advanced: [] as Record<string, boolean>[],
    connect: [] as [string[], boolean][],
  };
  const agents: AgentsResponse = {
    agents: [
      { id: "claude-code", name: "Claude Code", detected: true, connected: false },
      { id: "cursor", name: "Cursor", detected: false, connected: false },
    ],
    manual: [{ client: "LM Studio", path: "/x/.lmstudio/mcp.json", snippet: '{ "mcpServers": {} }' }],
  };
  const deps: WizardDeps = {
    loadConfig: async () => ({ services: {} }),
    testAndSaveAccount: async (username, password, onEvent) => {
      calls.signIn.push([username, password]);
      for (const e of over.events ?? [...NAMES.map((service) => ({ type: "service", service, status: "signed-in" }) as const), { type: "done", saved: true, store: "keyring" } as const])
        onEvent(e);
    },
    setServices: async (s) => void calls.services.push(s),
    setAdvanced: async (a) => void calls.advanced.push(a),
    listAgents: async () => agents,
    connectAgents: async (ids, skill): Promise<ConnectResponse> => {
      calls.connect.push([ids, skill]);
      return {
        results: ids.map((id) => ({ agent: id, name: agents.agents.find((a) => a.id === id)!.name, ok: true, restartHint: "Start a new session." })),
        skill: skill ? { ok: true } : undefined,
      };
    },
    ...over,
  };
  return { deps, calls };
}

function start(deps: WizardDeps) {
  const app = render(h(Wizard, { deps }));
  // The last frame with content: on exit Ink ends with an empty write.
  const frame = () => stripVTControlCharacters(app.frames.findLast((f) => f.trim()) ?? "");
  /** Wait until the frame shows text (Ink renders and reads input asynchronously). */
  const see = async (text: string) => {
    for (let i = 0; i < 100 && !frame().includes(text); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(frame().includes(text), `expected ${JSON.stringify(text)} in:\n${frame()}`);
    await new Promise((r) => setTimeout(r, 20)); // input listeners attach in an effect after the frame
  };
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      app.stdin.write(k);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { app, frame, see, press };
}

function assertFits(frames: string[], columns = 80) {
  for (const f of frames)
    for (const line of stripVTControlCharacters(f).split("\n")) assert.ok(line.length <= columns, `wider than ${columns}: ${line}`);
}

test("signs in, saves permissions, connects tools and shows the summary, never echoing the password", async () => {
  const { deps, calls } = fakes();
  const { app, frame, see, press } = start(deps);
  await see("1/5 Account");
  await see("Mahidol username (e.g. u65xxxxx): █");
  await press("u", "1", "2", "x", "\u007F", ENTER);
  await see("Password (nothing shows as you type): █");
  await press("hunter2", ENTER);

  await see("2/5 Sign-in test");
  await see("Signing in to each service once as u12.");
  await see("[ ok ]  Student portal");
  await see("Enter: continue");
  assert.deepEqual(calls.signIn, [["u12", "hunter2"]]);
  await press(ENTER);

  await see("3/5 Permissions");
  assert.match(frame(), /^> \[x\] Student portal {10}class schedule, academic calendar$/m);
  assert.match(frame(), /^  \[off\]  Submit finished assignment \(MyCourses\) {7}medium risk$/m);
  assert.match(frame(), /\[---\]  Registration, add\/drop, withdraw {4}never automated; stays with you/);
  assert.match(frame(), /^  \[x\] Let your AI call any MyCourses function$/m);
  assert.match(frame(), /^  \[x\] Public faculty sites$/m);
  await press(DOWN, " ");
  await see("[ ] Student information");
  await press(ENTER);
  await see("4/5 AI tools");
  assert.equal(calls.services[0].myprofile, false);
  assert.equal(calls.services[0].portal, true);
  assert.deepEqual(calls.advanced, [{ moodle: true, public: true }]);

  await see("Found 1 AI tool on this computer.");
  await see("> [x] Claude Code");
  await see('Type to add another tool (2 supported), e.g. "cursor"');
  await press("cur");
  await see("Add a tool: cur");
  await see("> [ ] Cursor");
  await press(" ");
  await see("[x] Cursor");
  await press(ENTER);
  await see("[ ok ]  Cursor");
  await see("Set up by hand");
  assert.ok(!frame().includes("mu-ict skill  "), "an installed skill is reported on Done, not as a row");
  assert.deepEqual(calls.connect, [[["claude-code", "cursor"], true]]);
  await press(ENTER);

  await see("5/5 Done");
  await see("✓ You're set up.");
  await see("Services    6 of 7, read-only");
  await see("Skill       installed");
  await see("AI tools    Claude Code, Cursor");
  assert.match(frame(), /^  Cursor {10}start a new session$/m);
  await see("Change this any time: npx mu-ict-mcp setup");
  assert.ok(!app.frames.some((f) => f.includes("hunter2")), "the password never appears on screen");
  assertFits(app.frames);
  app.unmount();
});

test("a wrong password stops after one try, shows the rest as not tried, and asks for the password again", async () => {
  const events: AccountEvent[] = [
    ...NAMES.map((service) => ({ type: "service", service, status: "signing-in" }) as const),
    { type: "service", service: "mycourses", status: "failed", failure: "wrong-password" },
    ...NAMES.filter((n) => n !== "mycourses").map((service) => ({ type: "service", service, status: "failed", failure: "wrong-password" }) as const),
    { type: "done", saved: false },
  ];
  const { deps, calls } = fakes({ events });
  const { app, frame, see, press } = start(deps);
  await see("Mahidol username");
  await press("u12", ENTER, "bad", ENTER);
  await see("x Wrong username or password.");
  assert.match(frame(), /\[fail\]  MyCourses {18}wrong username or password/);
  assert.match(frame(), /\[skip\]  Student portal {13}not tried/);
  await see("Nothing was saved. Check your password, then enter it again.");
  assert.ok(!frame().includes("Signing in to each service"), "the failed frame drops the intro, as designed");
  await see("Enter password again? (Y/n)");
  assert.equal(calls.signIn.length, 1);

  await press(ENTER);
  await see("1/5 Account");
  await see("Mahidol username (e.g. u65xxxxx): u12");
  await see("Password (nothing shows as you type): █");
  assert.equal(calls.signIn.length, 1, "no automatic retry");
  assertFits(app.frames);
  app.unmount();
});

test("other failures say why per service and save nothing", async () => {
  const events: AccountEvent[] = [
    ...NAMES.map((service) => ({ type: "service", service, status: "failed", failure: "offline" }) as const),
    { type: "done", saved: false },
  ];
  const { deps } = fakes({ events });
  const { app, see, press } = start(deps);
  await see("Mahidol username");
  await press("u12", ENTER, "pw", ENTER);
  await see("[fail]  e-Payment                  no connection");
  await see("x No service signed in.");
  await see("Try again? (Y/n)");
  app.unmount();
});

test("a saved password can be kept, and the file fallback is called out", async () => {
  const kept = fakes({ loadConfig: async () => ({ username: "u12", credentialStore: "keyring", services: { "e-payment": false } }) });
  const a = start(kept.deps);
  await a.see("Mahidol username (e.g. u65xxxxx): u12█");
  await a.press(ENTER);
  await a.see("(nothing shows as you type; Enter keeps the saved one)");
  await a.press(ENTER);
  await a.see("3/5 Permissions");
  await a.see("[ ] e-Payment");
  assert.equal(kept.calls.signIn.length, 0);
  await a.press(ENTER);
  await a.see("4/5 AI tools");
  await a.press(" ", DOWN, " ", ENTER); // untick Claude Code and the skill: nothing to connect
  await a.see("Enter: continue");
  await a.press(ENTER);
  await a.see("Account     u12, saved in");
  await a.see("(not re-tested)");
  await a.see("Skill       not installed");
  await a.see("AI tools    none connected");
  a.app.unmount();

  const file = fakes({
    events: [{ type: "service", service: "portal", status: "signed-in" }, { type: "done", saved: true, store: "file", keyringError: "no dbus", credentialsFile: "/srv/c.json" }],
  });
  const b = start(file.deps);
  await b.see("Mahidol username");
  await b.press("u12", ENTER, "pw", ENTER);
  await b.see("! Warning: no credential store found.");
  await b.see("/srv/c.json, readable only by your user.");
  b.app.unmount();
});

test("advanced switches toggle and save; the MyCourses one dims while MyCourses is off", async () => {
  const { deps, calls } = fakes({ loadConfig: async () => ({ username: "u12", credentialStore: "keyring", services: {}, advanced: { public: false } }) });
  const { app, frame, see, press } = start(deps);
  await see("Mahidol username");
  await press(ENTER, ENTER);
  await see("3/5 Permissions");
  assert.match(frame(), /^  \[ \] Public faculty sites$/m, "a saved off switch starts off");
  await press(DOWN, DOWN, " "); // MyCourses off
  await see("[ ] MyCourses");
  assert.match(frame(), /^  \[x\] Let your AI call any MyCourses function {5}needs MyCourses$/m);
  await press(...Array(5).fill(DOWN), " "); // past the last service to the first advanced switch, then off
  await see("> [ ] Let your AI call any MyCourses function");
  await press(DOWN, " ", UP, ENTER);
  await see("4/5 AI tools");
  assert.equal(calls.services[0].mycourses, false);
  assert.deepEqual(calls.advanced, [{ moodle: false, public: true }]);
  assertFits(app.frames);
  app.unmount();
});

test("a failed save of the advanced switches stays on Permissions and can be retried", async () => {
  let fail = true;
  const { deps, calls } = fakes({
    loadConfig: async () => ({ username: "u12", credentialStore: "keyring", services: {} }),
    setAdvanced: async (a) => {
      if (fail) throw new Error("disk full");
      calls.advanced.push(a);
    },
  });
  const { app, see, press } = start(deps);
  await see("Mahidol username");
  await press(ENTER, ENTER);
  await see("3/5 Permissions");
  await press(ENTER);
  await see("x Could not save: disk full");
  fail = false;
  await press(ENTER);
  await see("4/5 AI tools");
  assert.deepEqual(calls.advanced, [{ moodle: true, public: true }]);
  app.unmount();
});

test("a terminal narrower than 80 columns gets a narrower frame, so redraws erase every row they drew", async () => {
  const { deps } = fakes();
  const { app, see, press } = start(deps);
  // Ink's redraw erases one row per "\n"; a line wider than the terminal wraps into rows it never erases.
  Object.defineProperty(app.stdout, "columns", { value: 50 });
  Object.defineProperty(app.stdout, "rows", { value: 24 });
  const from = app.frames.length;
  app.stdout.emit("resize");
  await see("1/5 Account");
  await press("u", "1", "2", ENTER, "pw", ENTER);
  await see("Enter: continue");
  await press(ENTER);
  await see("3/5 Permissions");
  assertFits(app.frames.slice(from), 50);
  app.unmount();
});

test("with every service off there is nothing to test: Enter goes to Permissions and nothing is saved", async () => {
  const off = Object.fromEntries(NAMES.map((n) => [n, false]));
  const { deps, calls } = fakes({ loadConfig: async () => ({ services: off }) });
  const { app, see, press } = start(deps);
  await see("Mahidol username");
  await press("u12", ENTER, "pw", ENTER);
  await see("Nothing to test: every service is turned off.");
  await see("Enter: open Permissions");
  assert.equal(calls.signIn.length, 0, "no sign-in runs with no service on");
  await press(ENTER);
  await see("3/5 Permissions");
  await press(" ", ENTER); // turn the student portal back on
  await see("4/5 AI tools");
  await press(" ", DOWN, " ", ENTER);
  await see("Enter: continue");
  await press(ENTER);
  await see("Account     u12, not saved");
  await see("Services    1 of 7, read-only");
  assertFits(app.frames);
  app.unmount();
});

test("a failed look for AI tools says so, and Enter looks again", async () => {
  let fail = true;
  let looks = 0;
  const base = fakes();
  const { deps } = fakes({
    loadConfig: async () => ({ username: "u12", credentialStore: "keyring", services: {} }),
    listAgents: async () => {
      looks++;
      if (fail) throw new Error("EACCES: permission denied");
      return base.deps.listAgents();
    },
  });
  const { app, see, press } = start(deps);
  await see("Mahidol username");
  await press(ENTER, ENTER);
  await see("3/5 Permissions");
  await press(ENTER);
  await see("x Could not look for AI tools.");
  await see("EACCES: permission denied");
  await see("Enter: try again");
  fail = false;
  await press(ENTER);
  await see("Found 1 AI tool on this computer.");
  assert.equal(looks, 2);
  assertFits(app.frames);
  app.unmount();
});

test("a tool or skill that fails to connect shows [fail] with the reason and is not counted as connected", async () => {
  let reject = true;
  const { deps, calls } = fakes({
    loadConfig: async () => ({ username: "u12", credentialStore: "keyring", services: {} }),
    connectAgents: async (ids, skill): Promise<ConnectResponse> => {
      calls.connect.push([ids, skill]);
      if (reject) throw new Error("config locked");
      return {
        results: [{ agent: "claude-code", name: "Claude Code", ok: false, error: "could not write ~/.claude.json" }],
        skill: { ok: false, error: "no skills folder" },
      };
    },
  });
  const { app, frame, see, press } = start(deps);
  await see("Mahidol username");
  await press(ENTER, ENTER);
  await see("3/5 Permissions");
  await press(ENTER);
  await see("> [x] Claude Code");
  await press(ENTER);
  await see("x Could not connect: config locked");
  reject = false;
  await press(ENTER);
  await see("could not write ~/.claude.json");
  assert.match(frame(), /\[fail\]  Claude Code {16}could not write ~\/\.claude\.json/);
  assert.match(frame(), /\[fail\]  mu-ict skill {15}no skills folder/);
  assert.ok(!frame().includes("[ ok ]"), "a failed tool never shows as connected");
  assert.equal(calls.connect.length, 2);
  await press(ENTER);
  await see("5/5 Done");
  await see("Skill       not installed");
  await see("AI tools    none connected");
  assert.ok(!frame().includes("Next: restart your AI tools."));
  assertFits(app.frames);
  app.unmount();
});
