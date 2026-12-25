import { createHash, randomBytes } from "node:crypto";
import { SsoError, type MuSession } from "./sso.ts";

/** Decode Moodle's `moodlemobile://token=<base64>` redirect and check it answers our passport. */
export function decodeLaunchToken(redirect: string, wwwroot: string, passport: string): string {
  const m = /^[a-z]+:\/\/token=(.+)$/i.exec(redirect);
  if (!m) throw new SsoError("Moodle did not return a mobile token");
  const [signature, token] = Buffer.from(decodeURIComponent(m[1]), "base64").toString("utf8").split(":::");
  const expected = createHash("md5").update(wwwroot + passport).digest("hex");
  if (signature !== expected || !token) throw new SsoError("Moodle mobile token failed the passport check");
  return token;
}

/**
 * MyCourses through Moodle's official web service API. The wstoken comes from the
 * mobile-app launch flow using the SSO session, and outlives the MoodleSession cookie.
 */
export class Moodle {
  readonly #session: MuSession;
  readonly #wwwroot: string;
  #token?: Promise<string>;

  constructor(session: MuSession) {
    this.#session = session;
    this.#wwwroot = session.service("mycourses").origin;
  }

  token(): Promise<string> {
    if (!this.#token) {
      this.#token = this.#fetchToken();
      this.#token.catch(() => (this.#token = undefined));
    }
    return this.#token;
  }

  async #fetchToken(): Promise<string> {
    await this.#session.signIn("mycourses");
    for (let attempt = 0; ; attempt++) {
      const passport = randomBytes(8).toString("hex");
      const launch = new URL("/admin/tool/mobile/launch.php", this.#wwwroot);
      launch.search = new URLSearchParams({ service: "moodle_mobile_app", passport, urlscheme: "moodlemobile" }).toString();
      const nav = await this.#session.navigate("mycourses", launch.href);
      // An ordinary page instead of the moodlemobile:// redirect: Moodle's own session ended (it sends
      // /login/index.php and does not go to AD FS by itself). Sign in to MyCourses again once.
      if (attempt === 0 && /^https?:/i.test(nav.url)) {
        await this.#session.resignIn("mycourses", nav);
        continue;
      }
      return decodeLaunchToken(nav.url, this.#wwwroot, passport);
    }
  }

  /** Call a Moodle web service function. Gets a new token once if the stored one was revoked. */
  async call<T = unknown>(wsfunction: string, args: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = this.token();
      const body = new URLSearchParams([
        ["wstoken", await token],
        ["wsfunction", wsfunction],
        ["moodlewsrestformat", "json"],
        ...restArgs(args),
      ]);
      let res: Response, text: string;
      try {
        res = await fetch(new URL("/webservice/rest/server.php", this.#wwwroot), {
          method: "POST",
          body,
          // The REST endpoint never redirects; a redirect is never followed, as it could lead to a sign-out URL.
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        text = await res.text();
      } catch (e) {
        if (e instanceof DOMException && e.name === "TimeoutError") {
          throw new SsoError(`Moodle ${wsfunction}: no answer within ${REQUEST_TIMEOUT_MS / 1000} s`);
        }
        throw e;
      }
      if (res.status >= 300 && res.status < 400) throw new SsoError(`Moodle ${wsfunction}: redirected (HTTP ${res.status}) instead of answering`);
      let json: { exception?: string; errorcode?: string; message?: string } | null;
      try {
        json = JSON.parse(text);
      } catch {
        throw new SsoError(`Moodle ${wsfunction}: HTTP ${res.status}, not a JSON reply (${text.slice(0, 80).replace(/\s+/g, " ")})`);
      }
      if (json && typeof json === "object" && "exception" in json) {
        if (attempt === 0 && (json.errorcode === "invalidtoken" || json.errorcode === "accessexception")) {
          if (this.#token === token) this.#token = undefined;
          continue;
        }
        throw new SsoError(`Moodle ${wsfunction}: ${json.message ?? json.errorcode}`);
      }
      if (!res.ok) throw new SsoError(`Moodle ${wsfunction}: HTTP ${res.status}`);
      return withoutBearerKeys(json) as T;
    }
  }
}

/** Reply fields holding a bearer credential, e.g. site info's userprivateaccesskey (fetches the student's files without signing in). */
const BEARER_KEY = /(?:accesskey|token|sesskey)$/i;
/** `/tokenpluginfile.php/<userprivateaccesskey>/…`; plain `/pluginfile.php/…` serves the same file to a signed-in session. */
const TOKEN_PLUGINFILE = /\btokenpluginfile\.php\/[^/"'\s<>?]+\//gi;

/**
 * A Moodle reply without bearer keys: it reaches the agent's transcript (mu_call returns
 * moodle.* replies as sent). Key fields are dropped and tokenpluginfile URLs lose the key.
 */
export function withoutBearerKeys(value: unknown): unknown {
  if (typeof value === "string") return value.replace(TOKEN_PLUGINFILE, "pluginfile.php/");
  if (Array.isArray(value)) return value.map(withoutBearerKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !BEARER_KEY.test(k)).map(([k, v]) => [k, withoutBearerKeys(v)]));
  }
  return value;
}

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Moodle REST arguments in PHP array notation, as server.php reads them from $_POST:
 * `courseids[0]=1`, `options[0][name]=x`, booleans as 1/0. Null and undefined are left out
 * so Moodle applies its own default; an empty array or object sends nothing.
 */
export function restArgs(args: Record<string, unknown>): [string, string][] {
  const out: [string, string][] = [];
  const add = (key: string, value: unknown) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) value.forEach((v, i) => add(`${key}[${i}]`, v));
    else if (typeof value === "object") for (const [k, v] of Object.entries(value)) add(`${key}[${k}]`, v);
    else if (typeof value === "boolean") out.push([key, value ? "1" : "0"]);
    else if (typeof value === "string" || typeof value === "number") out.push([key, String(value)]);
    else throw new TypeError(`Moodle argument ${key}: cannot send a ${typeof value}`);
  };
  for (const [k, v] of Object.entries(args)) add(k, v);
  return out;
}
