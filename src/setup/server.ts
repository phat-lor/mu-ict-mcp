import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { extname } from "node:path";
import { createInterface } from "node:readline";
import { styleText } from "node:util";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import open from "open";
import { z } from "zod";
import { SERVICES } from "../auth/services.ts";
import { CONFIG_DIR, loadConfig, serviceEnabled, withConfigLock } from "../config.ts";
import { CREDENTIALS_FILE } from "../credentials.ts";
import { VERSION } from "../server.ts";
import { ACTIONS, advancedInfo, setAdvanced, setServices, testAndSaveAccount } from "./actions.ts";
import { connectAgents, listAgents } from "./agents.ts";
import { AccountRequest, AdvancedRequest, ConnectRequest, ServicesRequest, type AccountEvent, type SetupState } from "./api.ts";

const IDLE_TIMEOUT_MS = 30 * 60_000;
const WRONG_HOST =
  "This setup page only opens at the 127.0.0.1 link printed in the terminal (with its #token part).\n" +
  "Copy that link exactly; a different host name is refused to keep other websites out.\n";

/** The built setup app (vite build): dist/ui next to dist/setup in the package, or the build output in dev. */
const UI_DIR = [new URL("../ui/", import.meta.url), new URL("../../dist/ui/", import.meta.url), new URL("../../ui-dist/", import.meta.url)].find((d) => existsSync(new URL("index.html", d)));
const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
};
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export type SetupAppOptions = {
  token: string;
  /** Called on every authorised API request (resets the idle timeout). */
  onActivity: () => void;
  onFinish: () => void;
  /** Aborted when setup ends: an account test still running then saves nothing. */
  closing?: AbortSignal;
  testAccount?: (username: string, password: string, onEvent: (event: AccountEvent) => void, signal: AbortSignal) => Promise<void>;
  listAgents?: typeof listAgents;
  connectAgents?: (ids: string[], skill: boolean) => ReturnType<typeof connectAgents>;
};

/**
 * Loopback names only, any port (an SSH forward may use another local port). A DNS-rebinding page
 * sends its own host name, so this check, not the port, is what keeps other sites out.
 */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/**
 * The setup page and its API. The access token travels in the URL fragment (never sent to the
 * server or into logs); every API call must carry it, and the Host header must be a loopback
 * address, which stops other sites and DNS rebinding from driving the page.
 */
export function createSetupApp(opts: SetupAppOptions): Hono {
  const testAccount = opts.testAccount ?? testAndSaveAccount;
  const list = opts.listAgents ?? listAgents;
  const connect = opts.connectAgents ?? connectAgents;
  const expected = Buffer.from(`Bearer ${opts.token}`);
  const app = new Hono();

  app.use("*", async (c, next) => {
    if (!LOOPBACK_HOST.test(c.req.header("host") ?? "")) {
      if (c.req.path === "/") return c.text(WRONG_HOST, 403, SECURITY_HEADERS);
      return c.json({ error: "forbidden" }, 403, SECURITY_HEADERS);
    }
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
    return c.res;
  });

  app.get("/", async (c) => {
    if (!UI_DIR) return c.text("The setup app is not built. Reinstall mu-ict-mcp, or run npm run build in a source checkout.\n", 503);
    return c.html(await readFile(new URL("index.html", UI_DIR), "utf8"));
  });
  app.get("/assets/:file", async (c) => {
    const file = c.req.param("file");
    const type = CONTENT_TYPES[extname(file)];
    // Vite writes a flat assets/ folder; anything with a path separator or dot-dot is not ours.
    if (!UI_DIR || !type || !/^[\w.-]+$/.test(file) || file.includes("..")) return c.notFound();
    const body = await readFile(new URL(`assets/${file}`, UI_DIR)).catch(() => undefined);
    return body ? c.body(body, 200, { "content-type": type }) : c.notFound();
  });

  app.use("/api/*", async (c, next) => {
    const auth = Buffer.from(c.req.header("authorization") ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return c.json({ error: "forbidden" }, 403);
    opts.onActivity();
    return next();
  });

  app.get("/api/state", async (c) => {
    const config = await loadConfig();
    const state: SetupState = {
      version: VERSION,
      configDir: CONFIG_DIR,
      account: {
        username: config.username ?? "",
        store: config.credentialStore ?? null,
        credentialsFile: config.credentialStore === "file" ? CREDENTIALS_FILE : undefined,
      },
      services: SERVICES.map((s) => ({ name: s.name, label: s.label ?? s.name, summary: s.summary ?? "", enabled: serviceEnabled(config, s.name) })),
      actions: ACTIONS,
      advanced: advancedInfo(config),
    };
    return c.json(state);
  });

  // Tests the account against the real AD FS, streaming each service's progress; saved only if accepted.
  app.post("/api/account", async (c) => {
    const { username, password } = AccountRequest.parse(await c.req.json());
    c.header("content-type", "application/x-ndjson; charset=utf-8");
    return stream(
      c,
      async (s) => {
        // The page closing (or setup ending) abandons the test: it must not go on to save the password.
        const abandoned = new AbortController();
        s.onAbort(() => abandoned.abort());
        const signal = AbortSignal.any([abandoned.signal, c.req.raw.signal, ...(opts.closing ? [opts.closing] : [])]);
        let written = Promise.resolve();
        const send = (e: AccountEvent) => (written = written.then(() => s.write(JSON.stringify(e) + "\n")).then(() => undefined));
        await testAccount(username, password, send, signal);
        await written;
      },
      async (e) => console.error(`Setup: saving the account failed: ${e.message}`),
    );
  });

  app.post("/api/services", async (c) => {
    await setServices(ServicesRequest.parse(await c.req.json()).services);
    return c.json({ ok: true });
  });

  app.post("/api/advanced", async (c) => {
    await setAdvanced(AdvancedRequest.parse(await c.req.json()).advanced);
    return c.json({ ok: true });
  });

  app.get("/api/agents", async (c) => c.json(await list()));

  app.post("/api/connect", async (c) => {
    const { agents, skill } = ConnectRequest.parse(await c.req.json());
    return c.json(await connect(agents, skill));
  });

  app.post("/api/finish", (c) => {
    setImmediate(opts.onFinish);
    return c.json({ ok: true });
  });

  app.onError((e, c) => {
    const invalid = e instanceof z.ZodError || e instanceof SyntaxError;
    return c.json({ error: invalid ? "invalid request" : e instanceof Error ? e.message : String(e) }, invalid ? 400 : 500);
  });
  return app;
}

/** Run the local setup page on 127.0.0.1 until it is finished, idle, or the user picks the terminal. */
export async function runSetup(opts: { open: boolean }): Promise<void> {
  const token = randomBytes(24).toString("base64url");
  const closing = new AbortController();
  let finish!: () => void;
  const finished = new Promise<void>((r) => (finish = r));
  let idle = setTimeout(() => finish(), IDLE_TIMEOUT_MS);

  const app = createSetupApp({
    token,
    closing: closing.signal,
    onActivity: () => {
      clearTimeout(idle);
      idle = setTimeout(() => finish(), IDLE_TIMEOUT_MS);
    },
    onFinish: () => finish(),
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const host = `127.0.0.1:${port}`;
  const url = `http://${host}/#token=${token}`;
  const canPrompt = process.stdin.isTTY === true;
  const ssh = `(over SSH: ssh -L ${port}:127.0.0.1:${port} <server> then open the link)`;
  const title = styleText("bold", "MU ICT MCP setup");
  console.log(
    canPrompt
      ? `\n${title}\n\nOpen ${url} in a browser on this computer\n${ssh},\nor press Enter to set up here.\n\n` +
          `${styleText("dim", "Enter: set up here · Ctrl+C: quit")}`
      : `\n${title}\n\nOpen ${url} in a browser on this computer\n${ssh}.\n`,
  );
  if (canPrompt) process.stdout.write(`${styleText("bold", ">")} `);
  if (opts.open) await open(url).catch(() => {});

  // Whichever comes first: the page's "Finish", the idle timeout, or Enter for the terminal wizard.
  let terminal = false;
  const enter = canPrompt ? createInterface({ input: process.stdin }) : undefined;
  enter?.once("line", () => {
    terminal = true;
    finish();
  });
  await finished;
  enter?.close();
  clearTimeout(idle);
  server.close();
  // An account test still signing in now saves nothing; one already saving finishes before we go on.
  closing.abort();
  await withConfigLock(async () => {});
  // Loaded only when chosen: the terminal wizard pulls in its own UI libraries.
  if (terminal) await (await import("./terminal.ts")).runTerminalSetup();
  else console.log("Setup closed.");
}
