import { homedir } from "node:os";
import { Box, Text, render, useApp, useInput, useWindowSize } from "ink";
import { createElement as h, useEffect, useState, type ReactNode } from "react";
import { SERVICES } from "../auth/services.ts";
import { loadConfig, serviceEnabled, type Config } from "../config.ts";
import { CREDENTIALS_FILE } from "../credentials.ts";
import { ACTIONS, advancedInfo, setAdvanced, setServices, testAndSaveAccount } from "./actions.ts";
import { connectAgents, listAgents } from "./agents.ts";
import type { AccountEvent, AgentsResponse, ConnectResponse, SignInFailure } from "./api.ts";

// The setup steps in the terminal, for machines without a browser (VPS, SSH). React.createElement
// (h) instead of JSX: dev runs this file with Node's type stripping, which has no JSX transform.
// Every frame is 80 columns (narrower in a narrower terminal, where text wraps inside it) and reads the
// same without colour; colour is only a hint.

/** The setup actions, injectable so tests run without network, keyring or AI tool configs. */
export type WizardDeps = {
  loadConfig: typeof loadConfig;
  testAndSaveAccount: typeof testAndSaveAccount;
  setServices: typeof setServices;
  setAdvanced: typeof setAdvanced;
  listAgents: typeof listAgents;
  connectAgents: typeof connectAgents;
};
const DEFAULT_DEPS: WizardDeps = { loadConfig, testAndSaveAccount, setServices, setAdvanced, listAgents, connectAgents };

const WIDTH = 80;
const COLOR = !process.env.NO_COLOR; // https://no-color.org: any non-empty value turns colour off
const TONES = { ok: "green", bad: "red", warn: "yellow", acc: "cyan" } as const;
const STORE_NAME =
  process.platform === "darwin" ? "macOS Keychain" : process.platform === "win32" ? "Windows Credential Manager" : "Secret Service";
const SETUP_COMMAND = "npx mu-ict-mcp setup";

const FAILURE_TEXT: Record<SignInFailure, string> = {
  "wrong-password": "wrong username or password",
  "password-expired": "password expired; change it on Mahidol's site",
  "verification-required": "needs a sign-in in a browser first",
  "service-down": "the service is not answering",
  offline: "no connection",
};

const labelOf = (name: string) => SERVICES.find((s) => s.name === name)?.label ?? name;
const tildify = (path: string) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
/** "Class schedule, x." as a column note: "class schedule, x" (names such as "OMP" keep their case). */
const asNote = (text: string) => (/^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text).replace(/\.$/, "");

type Tone = keyof typeof TONES;
function T(props: { tone?: Tone; dim?: boolean; bold?: boolean; children?: ReactNode }) {
  return h(Text, { color: COLOR && props.tone ? TONES[props.tone] : undefined, dimColor: props.dim, bold: props.bold }, props.children);
}
const blank = () => h(Text, null, " ");
const cursor = "█";

/** Header with the step on the right, a full-width rule, then the step body. */
function Frame(props: { step: number; title: string; children?: ReactNode }) {
  // Never wider than the terminal: Ink erases one row per line it wrote, so a line the terminal
  // wraps would leave a stale row behind on every redraw.
  const width = Math.min(WIDTH, useWindowSize().columns);
  return h(
    Box,
    { flexDirection: "column", width },
    h(Box, { justifyContent: "space-between" }, h(T, { bold: true }, "MU ICT MCP setup"), h(T, { dim: true }, `${props.step}/5 ${props.title}`)),
    h(T, { dim: true }, "─".repeat(width)),
    blank(),
    props.children,
  );
}

/** "Prompt? (Y/n)": Enter or y answers yes. */
function useYesNo(onYes: () => void, onNo: () => void, isActive: boolean) {
  useInput(
    (input, key) => {
      if (key.return || input.toLowerCase() === "y") onYes();
      else if (input.toLowerCase() === "n") onNo();
    },
    { isActive },
  );
}

// 1. Account

function Account(props: {
  username: string;
  /** Username whose password is already saved; an empty password keeps it. */
  savedUsername?: string;
  startAt: "username" | "password";
  onSubmit: (username: string, password: string | null) => void;
}) {
  const [field, setField] = useState(props.startAt);
  const [username, setUsername] = useState(props.username);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const keepsSaved = !!props.savedUsername && username.trim() === props.savedUsername;

  useInput((input, key) => {
    const edit = field === "username" ? setUsername : setPassword;
    if (key.return) {
      if (field === "username") {
        if (!username.trim()) return setError("Enter your username.");
        setError("");
        setField("password");
      } else if (password) props.onSubmit(username.trim(), password);
      else if (keepsSaved) props.onSubmit(username.trim(), null);
      else setError(props.savedUsername ? "A new username needs its password." : "Enter your password.");
    } else if (key.backspace || key.delete) edit((v) => v.slice(0, -1));
    else if (key.upArrow && field === "password") setField("username");
    else if (input && !key.ctrl && !key.meta && !key.escape && !key.tab) edit((v) => v + input.replace(/[\r\n]/g, ""));
  });

  return h(
    Frame,
    { step: 1, title: "Account" },
    h(Text, null, "Sign in with your Mahidol account. Only your username and password."),
    blank(),
    h(Text, null, "Mahidol username ", h(T, { dim: true }, "(e.g. u65xxxxx)"), ": ", username, field === "username" ? cursor : ""),
    field === "password" &&
      h(
        Text,
        null,
        "Password ",
        h(T, { dim: true }, keepsSaved ? "(nothing shows as you type; Enter keeps the saved one)" : "(nothing shows as you type)"),
        ": ",
        cursor,
      ),
    error ? h(T, { tone: "bad" }, `x ${error}`) : null,
    blank(),
    h(T, { dim: true }, `Saved in your system's credential store (${STORE_NAME}).`),
  );
}

// 2. Sign-in test

/** Where the password is (no store: nothing saved); kept: it was not signed in with again this time. */
type Saved = { store?: "keyring" | "file"; credentialsFile?: string; kept?: boolean };
type Row = { status: "waiting" | "signing-in" | "signed-in" | "failed"; failure?: SignInFailure };

function SignIn(props: {
  username: string;
  password: string;
  services: string[];
  run: WizardDeps["testAndSaveAccount"];
  onSaved: (saved: Saved) => void;
  onRetry: () => void;
  onQuit: () => void;
  /** With every service off there is nothing to sign in to: go turn one on. */
  onPermissions: () => void;
}) {
  const [rows, setRows] = useState<Record<string, Row>>(() => Object.fromEntries(props.services.map((s) => [s, { status: "waiting" }])));
  // AD FS gets the password once; the first service to hear "wrong password" sent it, the rest reuse that answer.
  const [firstWrong, setFirstWrong] = useState<string>();
  const [done, setDone] = useState<Extract<AccountEvent, { type: "done" }>>();
  const [error, setError] = useState("");

  const none = !props.services.length;
  useEffect(() => {
    if (none) return;
    let ended = false;
    props
      .run(props.username, props.password, (e) => {
        if (e.type === "done") {
          ended = true;
          return setDone(e);
        }
        setRows((r) => ({ ...r, [e.service]: { status: e.status, failure: e.failure } }));
        if (e.failure === "wrong-password") setFirstWrong((f) => f ?? e.service);
      })
      .then(() => ended || setError("Sign-in stopped without an answer."))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []); // once: each new password mounts this step again

  const settled = !!done || !!error;
  useInput((_input, key) => key.return && done?.saved && props.onSaved({ store: done.store ?? "keyring", credentialsFile: done.credentialsFile }), {
    isActive: !!done?.saved,
  });
  useYesNo(props.onRetry, props.onQuit, settled && !done?.saved);
  useInput((_input, key) => key.return && props.onPermissions(), { isActive: none });

  if (none)
    return h(
      Frame,
      { step: 2, title: "Sign-in test" },
      h(T, { tone: "warn", bold: true }, "Nothing to test: every service is turned off."),
      h(Text, null, "  Turn on at least one service, then run setup again"),
      h(Text, null, "  to test and save your account. Nothing was saved."),
      blank(),
      h(T, { dim: true }, "Enter: open Permissions · Ctrl+C: quit"),
    );

  const row = (name: string) => {
    const { status, failure } = rows[name];
    const line = (tag: ReactNode, note?: ReactNode) => h(Text, { key: name }, "  ", tag, "  ", labelOf(name).padEnd(27), note ?? "");
    if (status === "signed-in") return line(h(T, { tone: "ok" }, "[ ok ]"));
    if (status === "signing-in") return line(h(T, { dim: true }, "[ .. ]"), h(T, { dim: true }, "signing in…"));
    if (status === "waiting") return line(h(T, { dim: true }, "[    ]"));
    if (failure === "wrong-password" && name !== firstWrong) return line(h(T, { dim: true }, "[skip]"), h(T, { dim: true }, "not tried"));
    return line(h(T, { tone: "bad" }, "[fail]"), h(T, { tone: "bad" }, FAILURE_TEXT[failure ?? "service-down"]));
  };

  let outcome: ReactNode = null;
  if (error) {
    outcome = [
      h(T, { key: "x", tone: "bad", bold: true }, "x Sign-in could not finish."),
      h(Text, { key: "m" }, `  ${error}`),
      blank(),
      h(Text, { key: "q" }, "Try again? ", h(T, { dim: true }, "(Y/n)"), " ", cursor),
    ];
  } else if (done && !done.saved) {
    const lines = firstWrong
      ? ["x Wrong username or password.", "Stopped after one try so your account won't get locked.", "Nothing was saved. Check your password, then enter it again."]
      : ["x No service signed in.", "Nothing was saved. Check the reasons above, then try again."];
    outcome = [
      h(T, { key: "x", tone: "bad", bold: true }, lines[0]),
      ...lines.slice(1).map((l) => h(Text, { key: l }, `  ${l}`)),
      h(Text, { key: "b" }, " "),
      h(Text, { key: "q" }, firstWrong ? "Enter password again? " : "Try again? ", h(T, { dim: true }, "(Y/n)"), " ", cursor),
    ];
  } else if (done?.saved) {
    outcome = [
      done.store === "file"
        ? h(
            Box,
            { key: "w", flexDirection: "column" },
            h(T, { tone: "warn", bold: true }, "! Warning: no credential store found."),
            h(Text, null, "  Your password is saved unencrypted in"),
            h(Text, null, `  ${tildify(done.credentialsFile ?? CREDENTIALS_FILE)}, readable only by your user.`),
            h(Text, null, process.platform === "linux"
              ? "  To encrypt it, install a Secret Service provider (e.g. GNOME Keyring)"
              : `  To encrypt it, make sure ${STORE_NAME} is available and unlocked,`),
            h(Text, null, "  and run setup again."),
          )
        : h(T, { key: "ok", tone: "ok", bold: true }, `✓ Signed in. Password saved in ${STORE_NAME}.`),
      h(Text, { key: "b" }, " "),
      h(T, { key: "k", dim: true }, "Enter: continue · Ctrl+C: quit"),
    ];
  }

  const failed = settled && !done?.saved; // the rows and the reason fill the frame; the intro goes
  return h(
    Frame,
    { step: 2, title: "Sign-in test" },
    !failed && [h(Text, { key: "i" }, `Signing in to each service once as ${props.username}.`), h(Text, { key: "b" }, " ")],
    Object.keys(rows).map(row),
    outcome && blank(),
    outcome,
  );
}

// 3. Permissions

function Permissions(props: {
  config: Config;
  save: WizardDeps["setServices"];
  saveAdvanced: WizardDeps["setAdvanced"];
  onDone: (enabled: number) => void;
}) {
  const advanced = advancedInfo(props.config);
  // One cursor over both switch lists: the services, then the advanced switches.
  const ids = [...SERVICES.map((s) => s.name), ...advanced.map((a) => `advanced:${a.id}`)];
  const [on, setOn] = useState(
    () =>
      new Set([
        ...SERVICES.filter((s) => serviceEnabled(props.config, s.name)).map((s) => s.name),
        ...advanced.filter((a) => a.enabled).map((a) => `advanced:${a.id}`),
      ]),
  );
  const [at, setAt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useInput(
    (input, key) => {
      if (key.upArrow) setAt((i) => Math.max(0, i - 1));
      else if (key.downArrow) setAt((i) => Math.min(ids.length - 1, i + 1));
      else if (input === " ")
        setOn((s) => {
          const next = new Set(s);
          if (!next.delete(ids[at])) next.add(ids[at]);
          return next;
        });
      else if (key.return) {
        setSaving(true);
        setError("");
        props
          .save(Object.fromEntries(SERVICES.map((s) => [s.name, on.has(s.name)])))
          .then(() => props.saveAdvanced(Object.fromEntries(advanced.map((a) => [a.id, on.has(`advanced:${a.id}`)]))))
          .then(() => props.onDone(SERVICES.filter((s) => on.has(s.name)).length))
          .catch((e: unknown) => {
            setSaving(false);
            setError(e instanceof Error ? e.message : String(e));
          });
      }
    },
    { isActive: !saving },
  );

  const pointer = (id: string) => (ids[at] === id ? h(T, { bold: true }, ">") : " ");
  return h(
    Frame,
    { step: 3, title: "Permissions" },
    h(Text, null, h(T, { bold: true }, "Read access"), "  ", h(T, { dim: true }, "Space: toggle · Enter: continue")),
    SERVICES.map((s) => h(Text, { key: s.name }, pointer(s.name), ` [${on.has(s.name) ? "x" : " "}] `, (s.label ?? s.name).padEnd(24), asNote(s.summary ?? ""))),
    blank(),
    h(Text, null, h(T, { bold: true }, "Actions"), "  ", h(T, { dim: true }, "coming soon; all off in this release")),
    ACTIONS.map((a) =>
      h(
        T,
        { key: a.id, dim: true },
        a.availability === "locked"
          ? `  [---]  ${a.label.padEnd(36)}never automated; stays with you`
          : // The design names the service only where the label leaves it open.
            `  [off]  ${(a.id === "submit-assignment" ? `${a.label} (${labelOf(a.service)})` : a.label).padEnd(45)}${a.risk} risk`,
      ),
    ),
    blank(),
    h(Text, null, h(T, { bold: true }, "Advanced"), "  ", h(T, { dim: true }, "more for your AI to read")),
    advanced.map((a) => {
      const id = `advanced:${a.id}`;
      // While the service it needs is off, the switch does nothing: dim it and say why.
      const idle = a.service !== null && !on.has(a.service);
      const box = ` [${on.has(id) ? "x" : " "}] `;
      return idle
        ? h(Text, { key: id }, pointer(id), h(T, { dim: true }, `${box}${a.label.padEnd(44)}needs ${labelOf(a.service!)}`))
        : h(Text, { key: id }, pointer(id), box, a.label);
    }),
    saving && [h(Text, { key: "b" }, " "), h(T, { key: "s", dim: true }, "Saving…")],
    error ? [h(Text, { key: "b" }, " "), h(T, { key: "e", tone: "bad" }, `x Could not save: ${error}`), h(T, { key: "k", dim: true }, "Enter: try again")] : null,
  );
}

// 4. AI tools

function Connect(props: { list: WizardDeps["listAgents"]; connect: WizardDeps["connectAgents"]; onDone: (result?: ConnectResponse) => void }) {
  const [found, setFound] = useState<AgentsResponse>();
  const [listError, setListError] = useState("");
  const [picked, setPicked] = useState(new Set<string>());
  const [skill, setSkill] = useState(true);
  const [query, setQuery] = useState("");
  const [cursorAt, setCursorAt] = useState(0);
  const [phase, setPhase] = useState<"choose" | "connecting" | "connected">("choose");
  const [result, setResult] = useState<ConnectResponse>();
  const [connectError, setConnectError] = useState("");

  const load = () => {
    setListError("");
    props
      .list()
      .then((r) => {
        setFound(r);
        setPicked(new Set(r.agents.filter((a) => a.detected).map((a) => a.id)));
      })
      .catch((e: unknown) => setListError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, []);

  const agents = found?.agents ?? [];
  const detected = agents.filter((a) => a.detected);
  const listed = agents.filter((a) => a.detected || picked.has(a.id));
  const matchesFor = (q: string) =>
    q ? agents.filter((a) => !listed.includes(a) && (a.id.includes(q) || a.name.toLowerCase().includes(q))).slice(0, 5) : [];
  const matches = matchesFor(query);
  const shown = [...listed, ...matches];
  const at = Math.min(cursorAt, shown.length); // index shown.length is the skill row

  useInput(
    (input, key) => {
      if (listError) return key.return && load();
      if (phase === "connected") return key.return && props.onDone(result);
      if (key.upArrow) setCursorAt(Math.max(0, at - 1));
      else if (key.downArrow) setCursorAt(Math.min(shown.length, at + 1));
      else if (input === " ") {
        if (at === shown.length) return setSkill((s) => !s);
        const id = shown[at].id;
        setPicked((p) => {
          const next = new Set(p);
          if (!next.delete(id)) next.add(id);
          return next;
        });
        setQuery("");
      } else if (key.return) {
        if (!picked.size) {
          setResult({ results: [] });
          return setPhase("connected");
        }
        setPhase("connecting");
        setConnectError("");
        props
          .connect([...picked], skill)
          .then((r) => {
            setResult(r);
            setPhase("connected");
          })
          .catch((e: unknown) => {
            setConnectError(e instanceof Error ? e.message : String(e));
            setPhase("choose");
          });
      } else if (key.backspace || key.delete) setQuery((v) => v.slice(0, -1));
      else if (input.trim() && !key.ctrl && !key.meta && !key.escape && !key.tab) {
        const next = (query + input.trim()).toLowerCase();
        setQuery(next);
        if (matchesFor(next).length) setCursorAt(listed.length); // the first match
      }
    },
    { isActive: (!!found && phase !== "connecting") || !!listError },
  );

  if (listError)
    return h(
      Frame,
      { step: 4, title: "AI tools" },
      h(T, { tone: "bad", bold: true }, "x Could not look for AI tools."),
      h(Text, null, `  ${listError}`),
      blank(),
      h(T, { dim: true }, "Enter: try again · Ctrl+C: quit"),
    );
  if (!found) return h(Frame, { step: 4, title: "AI tools" }, h(T, { dim: true }, "Looking for AI tools on this computer…"));

  const undetected = agents.find((a) => !a.detected);
  const status = (ok: boolean, name: string, error?: string) =>
    h(Text, { key: name }, "  ", ok ? h(T, { tone: "ok" }, "[ ok ]") : h(T, { tone: "bad" }, "[fail]"), "  ", ok ? name : name.padEnd(27), ok ? "" : h(T, { tone: "bad" }, error ?? "failed"));

  return h(
    Frame,
    { step: 4, title: "AI tools" },
    h(
      Text,
      null,
      detected.length ? `Found ${detected.length} AI tool${detected.length === 1 ? "" : "s"} on this computer.` : "No AI tools found on this computer.",
      "  ",
      h(T, { dim: true }, "Space: toggle · Enter: connect"),
    ),
    shown.map((a, i) =>
      h(Text, { key: a.id }, i === at ? h(T, { bold: true }, ">") : " ", ` [${picked.has(a.id) ? "x" : " "}] ${a.name}`, a.connected ? h(T, { dim: true }, " (connected)") : ""),
    ),
    h(Text, null, at === shown.length ? h(T, { bold: true }, ">") : " ", ` [${skill ? "x" : " "}] Also install the mu-ict skill (teaches your AI how to use it)`),
    query
      ? h(Text, null, `  Add a tool: ${query}${cursor}  `, h(T, { dim: true }, matches.length ? "Space: add" : "no match"))
      : undetected && h(T, { dim: true }, `  Type to add another tool (${agents.length} supported), e.g. "${undetected.id}"`),
    connectError ? [h(Text, { key: "b" }, " "), h(T, { key: "e", tone: "bad" }, `x Could not connect: ${connectError}`)] : null,
    phase !== "choose" && [h(Text, { key: "b" }, " "), h(Text, { key: "c" }, result && !result.results.length ? "No AI tools picked; nothing was connected." : "Connecting…")],
    result && [
      ...result.results.map((r) => status(r.ok, r.name, r.error)),
      // A skill that installed shows on Done; only a failure needs saying here.
      result.skill && !result.skill.ok && status(false, "mu-ict skill", result.skill.error),
    ],
    result &&
      found.manual.length > 0 && [
        h(Text, { key: "mb" }, " "),
        h(Text, { key: "mh" }, h(T, { bold: true }, "Set up by hand"), "  ", h(T, { dim: true }, found.manual.map((m) => m.client).join(" and "))),
        h(Text, { key: "mt" }, "  Add this to the tool's MCP settings, then restart it:"),
        ...found.manual.map((m) =>
          h(
            Box,
            { key: m.client, flexDirection: "column", paddingLeft: 2 },
            h(Text, null, `${m.client}: ${tildify(m.path)}`),
            h(T, { tone: "acc" }, m.snippet),
          ),
        ),
      ],
    result && [h(Text, { key: "b2" }, " "), h(T, { key: "k", dim: true }, "Enter: continue")],
  );
}

// 5. Done

function Done(props: { username: string; saved: Saved; enabled: number; connected?: ConnectResponse }) {
  const { exit } = useApp();
  useEffect(() => exit("done"), []); // the finished frame stays on screen

  const ok = props.connected?.results.filter((r) => r.ok) ?? [];
  const where =
    props.saved.store === "keyring"
      ? `saved in ${STORE_NAME}`
      : props.saved.store === "file"
        ? `saved unencrypted in ${tildify(props.saved.credentialsFile ?? CREDENTIALS_FILE)}`
        : "not saved";
  const nameWidth = Math.max(14, ...ok.map((r) => r.name.length)) + 2;
  const summary = (label: string, value: string) => h(Text, { key: label }, `  ${label.padEnd(12)}${value}`);

  return h(
    Frame,
    { step: 5, title: "Done" },
    h(T, { tone: "ok", bold: true }, "✓ You're set up."),
    blank(),
    summary("Account", `${props.username}, ${where}${props.saved.kept && props.saved.store ? " (not re-tested)" : ""}`),
    summary("Services", `${props.enabled} of ${SERVICES.length}, read-only`),
    summary("Actions", "all off"),
    summary("Skill", props.connected?.skill?.ok ? "installed" : "not installed"),
    summary("AI tools", ok.length ? ok.map((r) => r.name).join(", ") : "none connected"),
    ok.length > 0 && [
      h(Text, { key: "b" }, " "),
      h(T, { key: "n", bold: true }, "Next: restart your AI tools."),
      ...ok.map((r) => h(Text, { key: r.agent }, `  ${r.name.padEnd(nameWidth)}${asNote(r.restartHint ?? "")}`)),
    ],
    blank(),
    h(Text, null, "Change this any time: ", h(T, { tone: "acc" }, SETUP_COMMAND)),
  );
}

// The wizard

type Step = "account" | "signin" | "permissions" | "connect" | "done";

export function Wizard(props: { deps?: WizardDeps }) {
  const deps = props.deps ?? DEFAULT_DEPS;
  const { exit } = useApp();
  const [config, setConfig] = useState<Config>();
  const [loadError, setLoadError] = useState("");
  const [step, setStep] = useState<Step>("account");
  const [account, setAccount] = useState({ username: "", password: "", retry: false });
  const [saved, setSaved] = useState<Saved>({ store: "keyring" });
  const [enabled, setEnabled] = useState(0);
  const [connected, setConnected] = useState<ConnectResponse>();

  useEffect(() => {
    deps.loadConfig().then(setConfig, (e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, []);

  if (loadError)
    return h(Frame, { step: 1, title: "Account" }, h(T, { tone: "bad", bold: true }, "x Could not read your settings."), h(Text, null, `  ${loadError}`));
  if (!config) return h(Frame, { step: 1, title: "Account" }, h(T, { dim: true }, "Loading your settings…"));

  if (step === "account")
    return h(Account, {
      username: account.username || config.username || "",
      savedUsername: config.credentialStore ? config.username : undefined,
      startAt: account.retry ? "password" : "username",
      onSubmit: (username, password) => {
        if (password === null) {
          setAccount((a) => ({ ...a, username }));
          setSaved({ store: config.credentialStore ?? "keyring", credentialsFile: CREDENTIALS_FILE, kept: true });
          return setStep("permissions");
        }
        setAccount({ username, password, retry: false });
        setStep("signin");
      },
    });
  if (step === "signin")
    return h(SignIn, {
      username: account.username,
      password: account.password,
      services: SERVICES.filter((s) => serviceEnabled(config, s.name)).map((s) => s.name),
      run: deps.testAndSaveAccount,
      onSaved: (s) => {
        setSaved(s);
        setAccount((a) => ({ ...a, password: "" }));
        setStep("permissions");
      },
      onRetry: () => {
        setAccount((a) => ({ ...a, password: "", retry: true }));
        setStep("account");
      },
      onQuit: () => exit(),
      onPermissions: () => {
        // Nothing was tested or saved: Done reports the account as it already was.
        setAccount((a) => ({ ...a, username: config.credentialStore && config.username ? config.username : a.username, password: "" }));
        setSaved({ store: config.credentialStore, credentialsFile: CREDENTIALS_FILE, kept: true });
        setStep("permissions");
      },
    });
  if (step === "permissions")
    return h(Permissions, {
      config,
      save: deps.setServices,
      saveAdvanced: deps.setAdvanced,
      onDone: (n) => {
        setEnabled(n);
        setStep("connect");
      },
    });
  if (step === "connect")
    return h(Connect, {
      list: deps.listAgents,
      connect: deps.connectAgents,
      onDone: (r) => {
        setConnected(r);
        setStep("done");
      },
    });
  return h(Done, { username: account.username, saved, enabled, connected });
}

export async function runTerminalSetup(): Promise<void> {
  const result = await render(h(Wizard)).waitUntilExit();
  if (result === "done") return;
  console.log(`\nSetup stopped. Run ${SETUP_COMMAND} to start again.`);
  // Exit now: a sign-in still in flight must not go on to save a password the user walked away from.
  process.exit(130);
}
