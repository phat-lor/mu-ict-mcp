import { CookieJar } from "tough-cookie";
import { elementText, parseForms, type HtmlForm } from "./html.ts";

export type Credentials = { username: string; password: string };

export type Service = {
  name: string;
  /** Human name and one-line summary of what the agent gets, shown in setup. */
  label?: string;
  summary?: string;
  /** Origin every request for this service must stay on. */
  origin: string;
  /** URL that starts the service's AD FS sign-in (OIDC or SAML). */
  signInUrl: string;
  /**
   * Recognises the service's own "please log in" page. Several ICT apps send a signed-out
   * request there (200, no AD FS redirect), so without this the login page looks like content.
   */
  isSignedOutPage?: (page: Page) => boolean;
  /**
   * For replies that can't show sign-in state (e.g. JSON that is just empty when signed out):
   * a page to check, using isSignedOutPage.
   */
  signedOutProbePath?: string;
};

/** `truncated`: the body was cut at the request's maxBytes (the rest was not downloaded). */
export type Page = { url: string; status: number; body: string; bytes?: Uint8Array; truncated?: boolean };

export class SsoError extends Error {}
/** AD FS rejected the password. The session stops trying until credentials are replaced. */
export class InvalidCredentialsError extends SsoError {}
export class PasswordExpiredError extends SsoError {}
/** AD FS showed a page we can't complete headlessly (MFA, consent, unknown). */
export class UnexpectedIdpPageError extends SsoError {}
/**
 * AD FS itself is failing (an HTTP 5xx, or its own error or maintenance page) rather than asking the
 * student for something. Nothing the student can do in a browser fixes it; try again later.
 */
export class IdpUnavailableError extends SsoError {}
/** The service was still (or again) signed out after one fresh sign-in and replay. */
export class ServiceSessionLostError extends SsoError {}
/**
 * The service's app session had ended and the session has signed in to it again, but the request
 * belonged to the old app session (a WebForms postback carrying __VIEWSTATE, or a URL marked
 * sessionBound), so it was not replayed. GET the page again and redo the step once.
 */
export class SessionRenewedError extends SsoError {}

/** `headers` applies to this hop only (and its replay), not to the redirects that follow it. */
type Hop = { url: string; method: "GET" | "POST"; body?: string; contentType?: string; headers?: Record<string, string> };
/**
 * `signOutRedirect`: the service's own response redirected to a sign-out URL (e.g. e-Payment's
 * 302 to /adfs/oauth2/logout once its app session is gone). It was not requested.
 */
type Navigation = Page & { passedIdp: boolean; signOutRedirect?: string };

const MAX_HOPS = 25;
/** Default limit for one HTTP hop, headers and body together. */
const HOP_TIMEOUT_MS = 30_000;
// Fields AD FS puts in the auto-submitting form that hands the sign-in back to the service
// (OIDC form_post, SAML POST binding, WS-Fed).
const AUTO_POST_FIELDS = ["SAMLResponse", "code", "id_token", "wresult"];
// AD FS's own error page ("An error occurred", with an Activity ID) and generic outage or maintenance
// pages in front of it. MFA and account-notice pages have none of these.
const IDP_ERROR_PAGE = /\bid=["']?errorArea\b|>\s*An error occurred\b|\b(?:service|temporarily) unavailable\b|\bunder maintenance\b/i;

// A path segment that is a sign-out endpoint: logout, Logout.aspx, signout, login/logout.php,
// saml2-logout.php, SingleLogoutService.php, /adfs/oauth2/logout. Not a file that merely has the
// word in its name (logout.js, Week9_SignOut_Flow.html, dialog_output.py).
const SIGN_OUT_SEGMENT = /(?:log_?out|sign_?out)(?:service)?(?:\.(?:aspx|ashx|asmx|asp|php|jsp|do|cgi))?$/i;
// A query key or value that asks for sign-out: ?wa=wsignout1.0, ?action=signout, ?logout=true.
const SIGN_OUT_PARAM = /^(?:log_?out|sign_?out|wsignout[\w.]*)$/i;

/** Percent-decode until stable (IIS and AD FS decode %6F and double encoding), keeping bad escapes as they are. */
function decodeFully(s: string): string {
  for (let i = 0; i < 5; i++) {
    let next = s.replace(/%u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    try {
      next = decodeURIComponent(next);
    } catch {
      next = next.replace(/%[0-9a-f]{2}/gi, (m) => {
        try {
          return decodeURIComponent(m);
        } catch {
          return m;
        }
      });
    }
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * Never request these: e-Registration's Logout.aspx goes to /adfs/oauth2/logout and ends the AD FS
 * SSO session for every service (seen 2026-12-10); Moodle's /login/logout.php and
 * /admin/tool/mobile/logout.php end its session or token. The path and query are
 * decoded first, as the server would, so log%6Fut is still a sign-out.
 */
export function isSignOutUrl(url: string | URL): boolean {
  const u = new URL(url);
  const segments = decodeFully(u.pathname).split(/[\/\\]/).map((seg) => seg.replace(/;.*$/, "").replace(/[.\s]+$/, ""));
  if (segments.some((seg) => SIGN_OUT_SEGMENT.test(seg))) return true;
  for (const pair of u.search.slice(1).split("&")) {
    const [k = "", v = ""] = pair.split("=").map((x) => decodeFully(x.replace(/\+/g, " ")).trim());
    if (SIGN_OUT_PARAM.test(k) || SIGN_OUT_PARAM.test(v)) return true;
  }
  return false;
}

/**
 * One student's browser-like session across MU ICT services.
 *
 * All services sign in through the same AD FS, so after one password login the
 * AD FS SSO cookie signs in every other service without the password. When a
 * service session expires, the next request bounces through AD FS, gets signed
 * in again silently, and is replayed once.
 *
 * Each service keeps its own cookie jar; only AD FS cookies are shared. Services on
 * the same host clobber each other otherwise: signing in to myprofile replaces the
 * portal's ASP.NET_SessionId on student.ict.mahidol.ac.th and silently signs the
 * portal out (seen 2026-12-10).
 */
export class MuSession {
  readonly #idpJar = new CookieJar();
  readonly #jars = new Map<string, CookieJar>();
  readonly #idpHost: string;
  readonly #getCredentials: () => Promise<Credentials>;
  readonly #services: Map<string, Service>;
  readonly #signedIn = new Map<string, Promise<void>>();
  readonly #log: (line: string) => void;
  readonly #timeoutMs: number;
  /** The tail of each service's exclusive() queue. */
  readonly #exclusive = new Map<string, Promise<unknown>>();
  /** The cookie jar each returned page was fetched with, so resignIn(name, page) replaces only that session. */
  readonly #pageJar = new WeakMap<object, CookieJar>();
  #passwordLogin?: Promise<void>;
  /** Successful password logins so far; lets a request notice a login that finished while it was in flight. */
  #loginCount = 0;
  #credentialsError?: InvalidCredentialsError;

  constructor(opts: {
    services: Service[];
    getCredentials: () => Promise<Credentials>;
    idpOrigin?: string;
    /** Receives one redacted line per hop/decision. Never includes passwords, cookie values or tokens. */
    log?: (line: string) => void;
    /** Limit for one HTTP hop (headers and body). Default 30 s. */
    timeoutMs?: number;
  }) {
    this.#services = new Map(opts.services.map((s) => [s.name, s]));
    this.#getCredentials = opts.getCredentials;
    this.#idpHost = new URL(opts.idpOrigin ?? "https://idp.mahidol.ac.th").host;
    this.#log = opts.log ?? (() => {});
    this.#timeoutMs = opts.timeoutMs ?? HOP_TIMEOUT_MS;
  }

  /** Names and expiry of a service's cookies, or AD FS's with no name (values withheld). */
  async cookieSummary(name?: string): Promise<{ name: string; expires: string }[]> {
    const list = name
      ? await this.#jar(name).getCookies(this.service(name).signInUrl)
      : await this.#idpJar.getCookies(`https://${this.#idpHost}/adfs/`);
    return list.map((c) => ({ name: c.key, expires: c.expires instanceof Date ? c.expires.toISOString() : "session" }));
  }

  service(name: string): Service {
    const s = this.#services.get(name);
    if (!s) throw new Error(`Unknown service: ${name}`);
    return s;
  }

  /** Forget a rejected password so the next request may try again (after the user fixes it). */
  resetCredentials(): void {
    this.#credentialsError = undefined;
  }

  #jar(name: string): CookieJar {
    let jar = this.#jars.get(name);
    if (!jar) this.#jars.set(name, (jar = new CookieJar()));
    return jar;
  }

  /** Sign in to the service once; concurrent callers share the same attempt. */
  signIn(name: string): Promise<void> {
    let p = this.#signedIn.get(name);
    if (!p) {
      p = this.#navigate(name, { url: this.service(name).signInUrl, method: "GET" }).then((nav) => {
        if (nav.signOutRedirect) throw sessionLost(name, nav.signOutRedirect);
      });
      this.#signedIn.set(name, p);
      p.catch(() => {
        if (this.#signedIn.get(name) === p) this.#signedIn.delete(name);
      });
    }
    return p;
  }

  /**
   * Drop the service's cookies and sign in again (through AD FS SSO when it is still valid).
   * Pass the signed-out page that prompted this (from request() or navigate()): if the session it
   * came from was already replaced by another caller, this only waits for that sign-in.
   */
  resignIn(name: string, signedOutPage?: Page): Promise<void> {
    const seen = (signedOutPage && this.#pageJar.get(signedOutPage)) || this.#jars.get(name);
    return this.#renew(name, seen);
  }

  /**
   * Run `fn` after every earlier exclusive() call for this service has finished, whatever it ended
   * with. For request sequences that another request to the same service must not land inside:
   * some apps keep per-session state between steps (the semester last selected, a slip that can
   * only be fetched right after its own Detail postback), and a sign-in again replaces the jar.
   */
  exclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#exclusive.get(name) ?? Promise.resolve()).then(fn);
    this.#exclusive.set(name, run.catch(() => {}));
    return run;
  }

  /**
   * Replace the cookie jar `seen` (the one a signed-out answer came back on) with a fresh sign-in.
   * Concurrent callers that saw the same jar share one sign-in: once another caller has replaced
   * it, this only waits for that sign-in instead of dropping the new app session mid-replay.
   */
  async #renew(name: string, seen: CookieJar | undefined): Promise<void> {
    if (this.#signedIn.has(name)) await this.#signedIn.get(name)!.catch(() => {});
    if (this.#jars.get(name) === seen) {
      this.#signedIn.delete(name);
      this.#jars.delete(name);
      this.#log(`[${name}] signing in again`);
    }
    await this.signIn(name);
  }

  /**
   * For services with a signedOutProbe: check the session and sign in again if it is gone.
   * Use it when a reply could be "empty because signed out" rather than truly empty.
   * Returns true if it had to sign in again.
   */
  async verifySignedIn(name: string): Promise<boolean> {
    const { signedOutProbePath, isSignedOutPage } = this.service(name);
    if (!signedOutProbePath || !isSignedOutPage) return false;
    const jar = this.#jar(name);
    const nav = await this.#navigate(name, { url: new URL(signedOutProbePath, this.service(name).origin).href, method: "GET" });
    if (!nav.passedIdp && !nav.signOutRedirect && !isSignedOutPage(nav)) return false;
    this.#log(`[${name}] probe shows signed out`);
    await this.#renew(name, jar);
    return true;
  }

  /** Sign in to several services in parallel. Reports per service instead of failing the batch. */
  async warm(names: string[]): Promise<Record<string, string>> {
    const results = await Promise.allSettled(names.map((n) => this.signIn(n)));
    return Object.fromEntries(
      names.map((n, i) => {
        const r = results[i];
        return [n, r.status === "fulfilled" ? "signed in" : String(r.reason?.message ?? r.reason)];
      }),
    );
  }

  /**
   * Fetch a page of a service, signing in first if needed. If the app session had ended (the
   * request went through AD FS, landed on the app's login page, or the app redirected to a
   * sign-out URL, which is never requested), the session signs in again and replays the request
   * once; still signed out after that throws ServiceSessionLostError. A postback carrying
   * __VIEWSTATE or a `sessionBound` request is not replayed: SessionRenewedError instead.
   */
  async request(
    name: string,
    pathOrUrl: string,
    init?: {
      method?: "GET" | "POST";
      /** Pairs keep order and allow repeated names (e.g. a multi-select). */
      form?: Record<string, string> | [string, string][];
      json?: unknown;
      headers?: Record<string, string>;
      /** The URL is only valid in the current app session (e.g. a slip URL from a Detail postback). */
      sessionBound?: boolean;
      /** Cancels this request's own hops (e.g. the MCP client gave up). A shared sign-in is not cancelled. */
      signal?: AbortSignal;
      /**
       * Read at most this many bytes of the body; the rest is not downloaded and the page is marked
       * `truncated`. For downloads of unknown size (course files), so one huge file can't fill memory.
       */
      maxBytes?: number;
      /** Preserve bounded binary course downloads without decoding them as HTML. */
      binary?: boolean;
    },
  ): Promise<Page> {
    const svc = this.service(name);
    const url = new URL(pathOrUrl, svc.origin);
    if (url.origin !== svc.origin) throw new Error(`${url.href} is outside ${svc.name} (${svc.origin})`);
    await this.signIn(name);
    const hop: Hop =
      init?.json !== undefined
        ? { url: url.href, method: "POST", body: JSON.stringify(init.json), contentType: "application/json; charset=utf-8", headers: init.headers }
        : init?.form
          ? { url: url.href, method: "POST", body: new URLSearchParams(init.form).toString(), headers: init.headers }
          : { url: url.href, method: init?.method ?? "GET", headers: init?.headers };
    const signedOut = (n: Navigation) => n.passedIdp || n.signOutRedirect !== undefined || (svc.isSignedOutPage?.(n) ?? false);
    let jar = this.#jar(name); // the jar #navigate sends with, so recovery replaces only this one
    let nav = await this.#navigate(name, hop, init?.signal, init?.maxBytes, init?.binary);
    if (signedOut(nav)) {
      // Through AD FS the app is signed in again already; otherwise (its login page, or a sign-out
      // redirect that also cleared its auth cookie) drop its cookies and sign in again.
      if (nav.signOutRedirect || !nav.passedIdp) await this.#renew(name, jar);
      if (init?.sessionBound || (init?.form && new URLSearchParams(hop.body).has("__VIEWSTATE"))) {
        throw new SessionRenewedError(
          `${svc.name}: the app session had ended; signed in again, but ${redact(hop.url)} belonged to the old session, so it was not sent again. Load the page again.`,
        );
      }
      this.#log(`[${svc.name}] session had expired; signed in again, replaying ${hop.method} ${redact(hop.url)}`);
      jar = this.#jar(name);
      nav = await this.#navigate(name, hop, init?.signal, init?.maxBytes, init?.binary);
    }
    if (nav.signOutRedirect) throw sessionLost(name, nav.signOutRedirect);
    if (signedOut(nav)) throw new ServiceSessionLostError(`${svc.name}: still signed out after signing in again`);
    const page: Page = { url: nav.url, status: nav.status, body: nav.body, ...(nav.bytes && { bytes: nav.bytes }), ...(nav.truncated ? { truncated: true } : {}) };
    this.#pageJar.set(page, jar);
    return page;
  }

  /** Follow redirects, AD FS login and auto-submit forms until a regular page (or a non-http redirect). */
  async navigate(name: string, url: string, opts?: { signal?: AbortSignal }): Promise<Navigation> {
    const jar = this.#jar(name);
    const nav = await this.#navigate(name, { url, method: "GET" }, opts?.signal);
    if (nav.signOutRedirect) throw new SsoError(`Refusing to follow a sign-out URL (${redact(nav.signOutRedirect)}); it would end the SSO session`);
    this.#pageJar.set(nav, jar);
    return nav;
  }

  async #navigate(name: string, start: Hop, signal?: AbortSignal, maxBytes?: number, binary = false): Promise<Navigation> {
    const jar = this.#jar(name);
    const serviceOrigin = new URL(this.service(name).origin).origin;
    let hop = start;
    let passedIdp = false;
    let res: Response | undefined;
    let loginsWhenSent = this.#loginCount;
    for (let i = 0; i < MAX_HOPS; i++) {
      if (!res && isSignOutUrl(hop.url)) {
        throw new SsoError(`Refusing to follow a sign-out URL (${redact(hop.url)}); it would end the SSO session`);
      }
      if (!res) {
        loginsWhenSent = this.#loginCount;
        res = await this.#send(hop, jar, undefined, signal);
      }
      const onIdp = new URL(hop.url).host === this.#idpHost;
      passedIdp ||= onIdp;

      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        const next = new URL(location, hop.url);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          return { url: next.href, status: res.status, body: "", passedIdp }; // e.g. moodlemobile://token=…
        }
        if (!onIdp && isSignOutUrl(next) && new URL(hop.url).origin === serviceOrigin) {
          // The app's own answer once its session is gone. Report it instead of
          // following it; any other route to a sign-out URL is refused at the top of the loop.
          this.#log(`[${name}] app redirected to a sign-out URL; not following it`);
          return { url: hop.url, status: res.status, body: "", passedIdp, signOutRedirect: next.href };
        }
        hop = { url: next.href, method: "GET" };
        res = undefined;
        continue;
      }

      const target = new URL(hop.url);
      if (binary && !onIdp && target.origin === serviceOrigin && target.pathname.startsWith("/pluginfile.php/")) {
        if (!maxBytes) throw new Error("A bounded download is required for binary files.");
        const { bytes, truncated } = await this.#body(res, hop, maxBytes, true);
        return { url: hop.url, status: res.status, body: "", bytes, passedIdp, ...(truncated && { truncated }) };
      }
      const { body, truncated } = await this.#body(res, hop, maxBytes);
      const status = res.status;
      res = undefined;
      const forms = parseForms(body, hop.url);

      if (onIdp) {
        if (/\/adfs\/portal\/updatepassword/i.test(hop.url)) {
          throw new PasswordExpiredError("Your MU password has expired. Change it at https://myinternet.mahidol.ac.th/ and try again.");
        }
        const login = forms.find((f) => "Password" in f.inputs);
        if (login) {
          if (this.#credentialsError) throw this.#credentialsError;
          if (this.#passwordLogin) {
            this.#log("  AD FS login form: another request is already logging in, waiting for it");
            // Another request is logging in; wait for it, then retry this AD FS page with the new SSO cookie.
            await this.#passwordLogin.catch(() => {});
            if (this.#credentialsError) throw this.#credentialsError;
            if (hop.method !== "GET") throw new SsoError("AD FS login raced with a non-GET request");
            continue;
          }
          if (this.#loginCount !== loginsWhenSent && hop.method === "GET") {
            // This login page was fetched before another request's login finished; the SSO cookie exists now.
            this.#log("  AD FS login form is stale (a login completed meanwhile), fetching it again");
            continue;
          }
          this.#log(`  AD FS login form (fields: ${Object.keys(login.inputs).join(", ")}): submitting credentials`);
          const sent = this.#submitPassword(login, hop.url, jar, signal);
          // Waiters only need to know it settled (they re-check #credentialsError). Swallow the rejection
          // here, or a failed login nobody else waits on becomes an unhandled rejection that kills the server.
          this.#passwordLogin = sent.then(() => undefined, () => undefined);
          try {
            const r = await sent;
            this.#loginCount++;
            loginsWhenSent = this.#loginCount;
            hop = r.hop;
            res = r.res;
          } finally {
            this.#passwordLogin = undefined;
          }
          continue;
        }
      }

      // Only AD FS's own hand-back form is submitted, and only to this service or AD FS itself. Forms in
      // service pages and files (a classmate's notes.md with <input name=code>) are content, never posted.
      const autoPost = onIdp
        ? forms.find(
            (f) =>
              f.method === "post" &&
              AUTO_POST_FIELDS.some((k) => k in f.inputs) &&
              [serviceOrigin, `${new URL(hop.url).protocol}//${this.#idpHost}`].includes(new URL(f.action).origin),
          )
        : undefined;
      if (autoPost) {
        this.#log(`  auto-submit form → POST ${redact(autoPost.action)} (fields: ${Object.keys(autoPost.inputs).join(", ")})`);
        hop = { url: autoPost.action, method: "POST", body: new URLSearchParams(autoPost.inputs).toString() };
        continue;
      }

      if (onIdp && (status >= 500 || IDP_ERROR_PAGE.test(body))) {
        this.#log(`  AD FS error page (HTTP ${status}) at ${redact(hop.url)}`);
        throw new IdpUnavailableError(
          `AD FS (${this.#idpHost}) is not working right now (HTTP ${status}${status < 500 ? ", its error page" : ""} at ${new URL(hop.url).pathname}); try again later.`,
        );
      }
      if (onIdp) {
        this.#log(`  unexpected AD FS page; forms: ${JSON.stringify(forms.map((f) => ({ action: redact(f.action), fields: Object.keys(f.inputs) })))}`);
        throw new UnexpectedIdpPageError(
          `AD FS showed a page this client can't complete (${new URL(hop.url).pathname}). ` +
            "MFA or an account notice may be required; sign in once in a browser.",
        );
      }
      return { url: hop.url, status, body, passedIdp, ...(truncated ? { truncated } : {}) };
    }
    throw new SsoError(`Too many redirects starting from ${start.url}`);
  }

  /** POST the AD FS login form. Rejects with InvalidCredentialsError if AD FS shows the form again. */
  async #submitPassword(form: HtmlForm, pageUrl: string, jar: CookieJar, signal?: AbortSignal): Promise<{ hop: Hop; res: Response }> {
    const { username, password } = await this.#getCredentials();
    const inputs: Record<string, string> = { ...form.inputs, Password: password };
    // AD FS here wants the down-level name; better-mycourses confirmed "STUDENT\uXXXXXXX".
    inputs.UserName = /[\\@]/.test(username) ? username : `STUDENT\\${username}`;
    if ("AuthMethod" in inputs && !inputs.AuthMethod) inputs.AuthMethod = "FormsAuthentication";
    inputs.Kmsi = "true"; // "keep me signed in": longer-lived AD FS SSO cookie
    const hop: Hop = { url: form.action, method: "POST", body: new URLSearchParams(inputs).toString() };
    const res = await this.#send(hop, jar, pageUrl, signal);

    if (res.status === 200) {
      const { body } = await this.#body(res, hop);
      if (parseForms(body, hop.url).some((f) => "Password" in f.inputs)) {
        this.#log(`  AD FS showed the login form again: "${elementText(body, "errorText")}"`);
        const reason = elementText(body, "errorText") || "AD FS rejected the username or password";
        this.#credentialsError = new InvalidCredentialsError(
          `${reason}. Not retrying, to avoid locking your MU account; update your stored password.`,
        );
        throw this.#credentialsError;
      }
      return { hop, res: new Response(body, { status: 200, headers: res.headers }) };
    }
    return { hop, res };
  }

  /** One HTTP hop. AD FS cookies live in the shared jar; everything else in the service's jar. */
  async #send(hop: Hop, serviceJar: CookieJar, referer?: string, signal?: AbortSignal): Promise<Response> {
    const jar = new URL(hop.url).host === this.#idpHost ? this.#idpJar : serviceJar;
    const headers: Record<string, string> = {
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      ...hop.headers,
    };
    const cookie = await jar.getCookieString(hop.url);
    if (cookie) headers.cookie = cookie;
    if (referer) headers.referer = referer;
    if (hop.body !== undefined) headers["content-type"] = hop.contentType ?? "application/x-www-form-urlencoded";
    // The timeout also covers reading the body (#body), which uses the same signal.
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const res = await this.#timed(hop, fetch(hop.url, { method: hop.method, headers, body: hop.body, redirect: "manual", signal: signal ? AbortSignal.any([timeout, signal]) : timeout }));
    const setCookies = res.headers.getSetCookie();
    for (const c of setCookies) {
      await jar.setCookie(c, hop.url, { ignoreError: true });
    }
    const location = res.headers.get("location");
    this.#log(
      `${hop.method} ${redact(hop.url)} → ${res.status}` +
        (location ? ` Location: ${redact(new URL(location, hop.url).href)}` : "") +
        (setCookies.length ? ` Set-Cookie: ${setCookies.map((c) => c.split("=")[0]).join(", ")}` : "") +
        ` (sent cookies: ${cookie ? cookie.split("; ").map((c) => c.split("=")[0]).join(", ") : "none"})`,
    );
    return res;
  }

  /** The body as text; with maxBytes, only that many bytes are read and the rest of the download is cancelled. */
  #body(res: Response, hop: Hop, maxBytes?: number, binary = false): Promise<{ body: string; bytes?: Uint8Array; truncated: boolean }> {
    if (maxBytes === undefined || !res.body) return this.#timed(hop, res.text().then((body) => ({ body, truncated: false })));
    const reader = res.body.getReader();
    return this.#timed(
      hop,
      (async () => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        let truncated = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (size + value.length > maxBytes) {
            chunks.push(value.subarray(0, maxBytes - size));
            truncated = true;
            await reader.cancel();
            break;
          }
          chunks.push(value);
          size += value.length;
        }
        if (binary) return { body: "", bytes: Buffer.concat(chunks), truncated };
        // stream: true holds back a UTF-8 sequence cut at the limit instead of decoding it as U+FFFD.
        return { body: new TextDecoder().decode(Buffer.concat(chunks), { stream: truncated }), truncated };
      })(),
    );
  }

  /** A hop's TimeoutError as an SsoError naming the host, like moodle.ts. A caller's abort passes through. */
  async #timed<T>(hop: Hop, p: Promise<T>): Promise<T> {
    try {
      return await p;
    } catch (e) {
      if (e instanceof DOMException && e.name === "TimeoutError") {
        const u = new URL(hop.url);
        throw new SsoError(`${u.host} did not answer within ${this.#timeoutMs / 1000} s (${hop.method} ${u.pathname}); try again later`);
      }
      throw e;
    }
  }
}

function sessionLost(name: string, signOutUrl: string): ServiceSessionLostError {
  return new ServiceSessionLostError(
    `${name} ended its session right after signing in (it redirected to ${redact(signOutUrl)}, which was not followed, ` +
      "so other MU services stay signed in). Try again in a few minutes.",
  );
}

const SECRET_PARAMS = /^(code|id_token|access_token|state|nonce|samlrequest|samlresponse|signature|passport|token|wstoken|client-request-id)$/i;

/** URL with secret query values shortened, so logs show the shape of a flow but not its credentials. */
export function redact(url: string): string {
  if (/^[a-z]+:\/\/token=/i.test(url)) return url.replace(/token=.*/i, "token=[redacted]");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  for (const [k, v] of u.searchParams) {
    if (SECRET_PARAMS.test(k)) u.searchParams.set(k, `redacted:${v.length}`);
    else if (v.length > 80) u.searchParams.set(k, `${v.slice(0, 40)}…`);
  }
  // Decode only non-ASCII (Thai) for readability; an encoded ASCII letter (log%6Fut) stays visible.
  return u.href.replace(/(?:%[89a-f][0-9a-f])+/gi, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });
}
