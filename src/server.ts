import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Moodle } from "./auth/moodle.ts";
import { SERVICES, STATUS_PROBES, WARM_SERVICES } from "./auth/services.ts";
import { MuSession, type Credentials, type Service } from "./auth/sso.ts";
import { OPERATIONS } from "./catalog/index.ts";
import { callRefusal, Catalog, describe, describePage, indexPage, OPS_URI, validate } from "./catalog/registry.ts";
import { search } from "./catalog/search.ts";
import type { Context } from "./catalog/types.ts";
import { loadConfig, serviceEnabled, type Config } from "./config.ts";
import { loadCredentials } from "./credentials.ts";
import { MoodleGateway, type MoodleCaller } from "./moodle/gateway.ts";
import { readForm } from "./webforms/form.ts";
import { postback } from "./webforms/postback.ts";

// Resolves from both src/ (dev) and dist/ (published): each sits one level below the package root.
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** Text shown for a tool result; the full data stays in structuredContent. */
const TEXT_LIMIT = 20_000;
/** Above this a result is refused rather than cut, since cut JSON is wrong data. */
export const RESULT_LIMIT = 200_000;

const text = (out: unknown): CallToolResult => ({
  content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }],
});

/** Cut text at a code-point boundary and say how much is missing. */
export function truncate(full: string, limit = TEXT_LIMIT): string {
  if (full.length <= limit) return full;
  const cut = full.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""); // never split a surrogate pair
  return (
    `${cut}\n…[truncated: showing ${cut.length} of ${full.length} characters. The complete result is in structuredContent if your client shows it; ` +
    "otherwise narrow the call (one course, fewer ids, a smaller limit, time window or page) to see the rest]"
  );
}

/** Identifies a username and password without keeping the password itself. */
const fingerprint = (c: Credentials) => createHash("sha256").update(`${c.username}\0${c.password}`).digest("hex");

/** Platform ids, and lower-case service names and spellings that mean one (e.g. "e-registration"). */
const PLATFORMS = [...new Set([...OPERATIONS.map((op) => op.platform), "moodle"])];
const squash = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
const PLATFORM_ALIASES = new Map<string, string>([
  ...PLATFORMS.map((p) => [squash(p), p] as const),
  ...OPERATIONS.flatMap((op) => (op.service ? [[squash(op.service), op.platform] as const] : [])),
]);

/**
 * Tests replace the parts that reach Mahidol: `services` (origins pointed at mocks; still filtered
 * by `config`), `idpOrigin` and `getCredentials`.
 */
export function createServer(
  config: Config,
  deps: { services?: Service[]; idpOrigin?: string; getCredentials?: () => Promise<Credentials> } = {},
): McpServer {
  const enabled = (deps.services ?? SERVICES).filter((s) => serviceEnabled(config, s.name));
  const isEnabled = (name: string) => enabled.some((s) => s.name === name);
  // Re-read config on every password login so a password changed in setup applies without a restart.
  const getCredentials = deps.getCredentials ?? (async () => loadCredentials(await loadConfig()));
  /** The credentials last sent to AD FS; mu_status retries a rejected password only after it changes. */
  let lastSent: string | undefined;
  const session = new MuSession({
    services: enabled,
    idpOrigin: deps.idpOrigin,
    getCredentials: async () => {
      const c = await getCredentials();
      lastSent = fingerprint(c);
      return c;
    },
  });
  // The first signed-in call signs in to the common services together (one password login).
  let warmed: Promise<Record<string, string>> | undefined;
  const warm = () => (warmed ??= session.warm(WARM_SERVICES.filter(isEnabled)));

  // Moodle needs the mycourses service at construction, so it is made on first use.
  let moodle: Moodle | undefined;
  const moodleCaller: MoodleCaller = {
    call: <T>(fn: string, args?: Record<string, unknown>) => (moodle ??= new Moodle(session)).call<T>(fn, args),
  };
  // A future setup option goes here; until then every write is refused.
  const gateway = isEnabled("mycourses") ? new MoodleGateway(moodleCaller, { allowWrites: false }) : undefined;
  const catalog = new Catalog({ operations: OPERATIONS, enabled: isEnabled, gateway, advanced: config.advanced });

  async function run(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
    try {
      return await fn();
    } catch (e) {
      return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
    }
  }

  /**
   * "signed in" only when the page the service's sign-in lands on shows its signed-in version. A
   * signed-out answer there gets one fresh sign-in and a second look. A service without a known
   * page says only that its sign-in completed: an app session can end later without notice.
   */
  async function checkSignIn(name: string): Promise<string> {
    await session.signIn(name);
    const probe = STATUS_PROBES[name];
    if (!probe) return "sign-in completed; not checked (no status page known for this service)";
    // In the service's exclusive queue: a probe GET, or the sign-in again that replaces the cookie jar,
    // must not land between the steps of an operation running on the same app session.
    return session.exclusive(name, async () => {
      let page = await session.request(name, probe.path);
      if (page.body.includes(probe.signedIn)) return "signed in";
      await session.resignIn(name, page);
      page = await session.request(name, probe.path);
      if (page.body.includes(probe.signedIn)) return "signed in";
      throw new Error(`Not signed in: ${probe.path} still did not show the signed-in page after signing in again (HTTP ${page.status}).`);
    });
  }

  const server = new McpServer({ name: "mu-ict", version: VERSION });

  server.registerTool(
    "mu_status",
    {
      description:
        "Check sign-in to every enabled MU ICT service now (signing in again where a session expired) and report each one's state (\"signed in\" means its home page was just checked). Use it when an operation reports a sign-in problem. " +
        "A password MU rejected is not sent again until the student changes it in setup, so calling this again does not retry it.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () =>
      run(async () => {
        // A fresh check each time: look at each service's signed-in landing page,
        // and retry a password login only if the saved credentials changed since the last one sent.
        // Re-sending a password AD FS rejected counts toward locking the student's account.
        const current = await getCredentials().then(fingerprint, () => undefined);
        if (current !== lastSent) session.resetCredentials();
        const names = enabled.map((s) => s.name);
        const results = await Promise.allSettled(names.map(checkSignIn));
        return text(
          Object.fromEntries(
            names.map((n, i) => {
              const r = results[i];
              return [n, r.status === "fulfilled" ? r.value : String(r.reason?.message ?? r.reason)];
            }),
          ),
        );
      }),
  );

  server.registerTool(
    "mu_search",
    {
      description:
        "Find operations that answer a Mahidol ICT student question (timetable, grades, assignments, attendance, invoices, announcements, any MyCourses Moodle function). " +
        "Search first, then mu_describe the best match, then mu_call it.",
      inputSchema: {
        query: z.string().min(1).describe('The question in plain words, e.g. "attendance", "what is due this week", "GPA"'),
        platform: z
          .string()
          .optional()
          .describe(`Only this platform: ${PLATFORMS.join(", ")} (moodle holds the raw MyCourses functions; mycourses the curated ones)`),
        limit: z.number().int().min(1).max(50).default(10),
      },
      // Not closed-world: listing moodle.* fetches the MyCourses grant, which signs in.
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, platform: asked, limit }) =>
      run(async () => {
        const platform = asked === undefined ? undefined : PLATFORM_ALIASES.get(squash(asked));
        if (asked !== undefined && !platform) throw new Error(`Unknown platform "${asked}". Platforms: ${PLATFORMS.join(", ")}; or leave platform out.`);
        const { operations, note } = await catalog.list();
        const results = search(operations, query, { platform, limit });
        const lines = results.map((r) => `${r.id} (${r.kind}): ${r.title}. ${r.summary}`);
        if (!results.length) lines.push(`No operation matches "${query}"${platform ? ` on ${platform}` : ""}. Try other words or no platform filter.`);
        if (note) lines.push("", note);
        return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { results, ...(note && { note }) } };
      }),
  );

  server.registerTool(
    "mu_describe",
    {
      description:
        "Explain one operation before calling it: what it returns and how to read it, its input JSON Schema, gotchas, related operations and example args for mu_call.",
      inputSchema: { id: z.string().min(1).describe('Operation id from mu_search, e.g. "mycourses.attendance"') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) =>
      run(async () => {
        const op = catalog.get(id);
        return { content: [{ type: "text", text: describePage(op) }], structuredContent: describe(op) };
      }),
  );

  server.registerTool(
    "mu_call",
    {
      description:
        "Run a read operation by id with args matching its input schema from mu_describe, and return its JSON. " +
        "Write operations are not enabled in this release.",
      // Loose so that arguments put next to `id` reach the handler and are refused, not dropped.
      inputSchema: z.looseObject({
        id: z.string().min(1).describe('Operation id, e.g. "mycourses.attendance"'),
        args: z.record(z.string(), z.unknown()).default({}).describe("Arguments object; nested arrays and objects allowed"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ id, args, ...misplaced }) =>
      run(async () => {
        const stray = Object.keys(misplaced);
        if (stray.length) {
          throw new Error(
            `mu_call takes only "id" and "args"; got ${stray.map((k) => `"${k}"`).join(", ")} next to them. ` +
              `Put operation arguments inside args: {"id":${JSON.stringify(id)},"args":${JSON.stringify(misplaced)}}`,
          );
        }
        const op = catalog.get(id);
        const refused = callRefusal(op);
        if (refused) throw new Error(refused);
        const checked = validate(op, args);
        if (op.service) await warm();
        const memo = new Map<string, Promise<unknown>>();
        const ctx: Context = {
          session,
          moodle: moodleCaller,
          config,
          webforms: { readForm, postback: (service, form, opts) => postback(session, service, form, opts) },
          cache: <T>(key: string, load: () => Promise<T>) => {
            if (!memo.has(key)) memo.set(key, load());
            return memo.get(key) as Promise<T>;
          },
        };
        const result = await op.run(ctx, checked);
        const json = JSON.stringify(result) ?? "null";
        if (json.length > RESULT_LIMIT) {
          throw new Error(
            `${id} returned ${json.length} characters of JSON, over the ${RESULT_LIMIT} limit. ` +
              "Narrow the call (one course, fewer ids, a smaller limit or time window); mu_describe lists the arguments.",
          );
        }
        const structuredContent =
          result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : { result };
        return { content: [{ type: "text", text: truncate(op.text ? op.text(result) : json) }], structuredContent };
      }),
  );

  server.registerResource(
    "operation",
    new ResourceTemplate(`${OPS_URI}/{id}`, {
      // Listing and completion must not sign in, so neither fetches the Moodle grant: the list
      // has curated operations only; moodle.* pages still resolve by id and mu-ict://ops lists them.
      list: async () => ({
        resources: catalog.curated().map((op) => ({ uri: `${OPS_URI}/${op.id}`, name: op.id, title: op.title, description: op.summary })),
      }),
      complete: {
        id: async (value) =>
          catalog
            .ids()
            .filter((id) => id.startsWith(value))
            .slice(0, 100),
      },
    }),
    { title: "Operation", description: "How to use one operation: returns, gotchas, input schema and an example mu_call", mimeType: "text/markdown" },
    async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: describePage(catalog.get(String(id))) }] }),
  );

  server.registerResource(
    "operations",
    OPS_URI,
    { title: "Operations index", description: "Every operation available to the student, by platform", mimeType: "text/markdown" },
    async (uri) => {
      const { operations, note } = await catalog.list();
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: indexPage(operations, note) }] };
    },
  );

  return server;
}

export async function serveStdio(): Promise<void> {
  await createServer(await loadConfig()).connect(new StdioServerTransport());
}
