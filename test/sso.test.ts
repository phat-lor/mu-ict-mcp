import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { decodeLaunchToken } from "../src/auth/moodle.ts";
import { SERVICES } from "../src/auth/services.ts";
import { IdpUnavailableError, InvalidCredentialsError, isSignOutUrl, MuSession, ServiceSessionLostError, SessionRenewedError, SsoError, UnexpectedIdpPageError } from "../src/auth/sso.ts";

// A mock AD FS (form login, SSO cookie, auto-submit form_post) and two relying parties.
const PASSWORD = "correct";
let idp: Server, sp: Server, idpOrigin = "", spOrigin = "";
let passwordPosts = 0;
let idpHits = 0;
let logoutHits = 0;
/** Every request the "e" app received: method, page, and the session cookie it carried. */
let eLog: { method: string; page: string; sid?: string }[] = [];
/** Every request the "a" app received (a redirects to its AD FS sign-in when signed out). */
let aLog: { method: string; page: string }[] = [];
/** Pages of "e" that end its app session even right after a sign-in (they answer the logout redirect). */
let eSignedOutPages = new Set<string>();
/** Every request the relying-party host received, as "METHOD /path". */
let spLog: string[] = [];
const expire = (rp: string) => {
  for (const s of spSessions) if (s.startsWith(`${rp}-`)) spSessions.delete(s);
};
let ssoValid = new Set<string>();
const spSessions = new Set<string>();

function cookies(req: IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? "").split(/;\s*/).filter(Boolean).map((c) => c.split("=") as [string, string]));
}
async function form(req: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return new URLSearchParams(body);
}
const html = (res: ServerResponse, body: string, headers: Record<string, string | string[]> = {}) =>
  res.writeHead(200, { "content-type": "text/html", ...headers }).end(body);

function loginPage(rp: string, error = "") {
  return `<form method="post" id="loginForm" action="/adfs/oauth2/authorize?rp=${rp}">
    <input id="userNameInput" name="UserName" type="email" value="" />
    <input name="Password" type="password" />
    <input name="Kmsi" type="checkbox" value="true" />
    <input name="AuthMethod" type="hidden" value="FormsAuthentication" />
  </form><span id="errorText">${error}</span>`;
}
function autoPost(rp: string) {
  return `<form method="POST" name="hiddenform" action="${spOrigin}/${rp}/callback">
    <input type="hidden" name="code" value="c-${rp}" /><input type="hidden" name="id_token" value="t" />
  </form><script>document.forms[0].submit()</script>`;
}

/**
 * "e" behaves like e-Payment: signed out, every page answers 302 straight to the
 * AD FS sign-out endpoint and clears its auth cookie.
 */
function logoutRedirect(res: ServerResponse) {
  const back = encodeURIComponent(`${spOrigin}/e/default`);
  res
    .writeHead(302, {
      location: `${idpOrigin}/adfs/oauth2/logout?post_logout_redirect_uri=${back}&x-client-SKU=ID_NET472`,
      "set-cookie": "ASP.NET_SessionId=; expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
    })
    .end("Object moved");
}

before(async () => {
  idp = createServer(async (req, res) => {
    const url = new URL(req.url!, idpOrigin);
    const rp = url.searchParams.get("rp")!;
    idpHits++;
    if (/logout/i.test(decodeURIComponent(url.pathname)) || /wsignout/i.test(decodeURIComponent(url.search))) {
      logoutHits++; // would end the SSO session for every service
      ssoValid.clear();
      return html(res, "<p>You have successfully signed out</p>");
    }
    // AD FS outages: a 503 from the load balancer, and AD FS's own error page (served with 200).
    if (rp === "idpdown") return res.writeHead(503, { "content-type": "text/html" }).end("<h1>Service Unavailable</h1>");
    if (rp === "idperror") {
      return html(res, `<div id="errorArea"><div id="openingMessage">An error occurred</div><div>Activity ID: 00000000-0000-0000-0000-000000000000</div></div>`);
    }
    if (rp === "idpmfa") return html(res, `<form method="post" action="/adfs/oauth2/authorize?rp=idpmfa"><input name="VerificationCode" /></form>`);
    if (req.method === "POST" && rp === "idphang") return; // the login form POST is accepted and never answered
    if (req.method === "POST") {
      passwordPosts++;
      // AD FS failing while it handles the password: a 503, and its own error page (200, no login form).
      if (rp === "postdown") return res.writeHead(503, { "content-type": "text/html" }).end("<h1>Service Unavailable</h1>");
      if (rp === "posterror") return html(res, `<div id="errorArea"><div id="openingMessage">An error occurred</div></div>`);
      const f = await form(req);
      assert.equal(f.get("UserName"), "STUDENT\\u6500000");
      if (f.get("Password") !== PASSWORD) return html(res, loginPage(rp, "Incorrect user ID or password."));
      const sso = `s${Math.random()}`;
      ssoValid.add(sso);
      return html(res, autoPost(rp), { "set-cookie": `MSISAuth=${sso}; Path=/adfs` });
    }
    if (ssoValid.has(cookies(req).MSISAuth)) {
      // "foreign": the IdP page posts its code to an origin that is not the service's.
      if (rp === "foreign") return html(res, autoPost(rp).replace(spOrigin, spOrigin.replace("127.0.0.1", "localhost")));
      return html(res, autoPost(rp));
    }
    // "slow" answers its login page late, so another request's login completes while it is in flight.
    if (rp === "slow") await new Promise((r) => setTimeout(r, 80));
    return html(res, loginPage(rp));
  });
  sp = createServer(async (req, res) => {
    const url = new URL(req.url!, spOrigin);
    const [, rp, page] = url.pathname.split("/");
    spLog.push(`${req.method} ${url.pathname}`);
    if (page === "hang") return; // accepts and never answers
    if (page === "stall") return void res.writeHead(200, { "content-type": "text/html" }).write("<p>"); // headers, then nothing
    if (rp === "cbhang" && page === "callback") return; // the hand-off POST from AD FS is never answered
    // 600 bytes, then the download stalls: a capped read must stop without waiting for the rest.
    if (page === "big.txt") return void res.writeHead(200, { "content-type": "text/plain" }).write("x".repeat(600));
    if (page === "thai.txt") return res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("กขค");
    // A file a classmate uploaded: looks like an OIDC form_post, but it is just content on the service.
    if (page === "notes.md") return html(res, `<form method="post" action="/${rp}/write?action=editsubmission"><input name="code" value="x"></form>`);
    if (page === "notes2.html") return html(res, `<form method="post" action="${idpOrigin}/adfs/oauth2/log%6Fut"><input name="code" value="x"></form>`);
    if (page === "evil") return res.writeHead(302, { location: `${idpOrigin}/adfs/oauth2/log%6Fut` }).end();
    if (page === "evil2") return res.writeHead(302, { location: `${idpOrigin}/adfs/ls/?wa=wsign%256Fut1.0` }).end();
    if (rp === "e") eLog.push({ method: req.method!, page, sid: cookies(req)["ASP.NET_SessionId"] });
    if (rp === "a") aLog.push({ method: req.method!, page });
    if (page === "signin") return res.writeHead(302, { location: `${idpOrigin}/adfs/oauth2/authorize?rp=${rp}` }).end();
    if (page === "callback") {
      const f = await form(req);
      assert.equal(f.get("code"), `c-${rp}`);
      const sid = `${rp}-${Math.random()}`;
      spSessions.add(sid);
      // Like the ICT apps: every app on the host uses the same cookie name at Path=/.
      return res.writeHead(302, { location: `/${rp}/home`, "set-cookie": `ASP.NET_SessionId=${sid}; Path=/` }).end();
    }
    const sid = cookies(req)["ASP.NET_SessionId"];
    if (!(spSessions.has(sid) && sid.startsWith(`${rp}-`))) {
      // "p" behaves like the portal: signed out it still answers 200, with a Login button and no data.
      if (rp === "p") return html(res, page === "data" ? `{"d":{}}` : `<a href="javascript:__doPostBack('ctl00$btnLogin','')">Login</a>`);
      // "m" behaves like myprofile: signed out it redirects to its own login page, not to AD FS.
      if (rp === "m") return page === "default" ? html(res, "<p>Please Log In</p>") : res.writeHead(302, { location: "/m/default" }).end();
      if (rp === "e") return logoutRedirect(res);
      return res.writeHead(302, { location: `/${rp}/signin` }).end();
    }
    if (rp === "p" && page === "data") return html(res, `{"d":{"2026-12-01":[]}}`);
    if (rp === "e" && eSignedOutPages.has(page)) {
      spSessions.delete(sid);
      return logoutRedirect(res);
    }
    return html(res, `<p>${rp} ${page}</p>`);
  });
  await Promise.all([new Promise<void>((r) => idp.listen(0, "127.0.0.1", r)), new Promise<void>((r) => sp.listen(0, "127.0.0.1", r))]);
  idpOrigin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  spOrigin = `http://127.0.0.1:${(sp.address() as AddressInfo).port}`;
});
after(() => {
  idp.close();
  sp.close();
  sp.closeAllConnections();
});
beforeEach(() => {
  passwordPosts = 0;
  idpHits = 0;
  logoutHits = 0;
  eLog = [];
  aLog = [];
  eSignedOutPages = new Set();
  spLog = [];
  ssoValid = new Set();
  spSessions.clear();
});

function newSession(password: string | null = PASSWORD, timeoutMs?: number) {
  let credentialReads = 0;
  const session = new MuSession({
    idpOrigin,
    timeoutMs,
    services: [
      ...["a", "b", "c", "e", "slow", "foreign", "idpdown", "idperror", "idpmfa", "idphang", "cbhang", "postdown", "posterror"].map((n) => ({ name: n, origin: spOrigin, signInUrl: `${spOrigin}/${n}/signin` })),
      {
        name: "p",
        origin: spOrigin,
        signInUrl: `${spOrigin}/p/signin`,
        isSignedOutPage: (pg: { body: string }) => pg.body.includes("ctl00$btnLogin"),
        signedOutProbePath: "/p/home",
      },
      {
        name: "m",
        origin: spOrigin,
        signInUrl: `${spOrigin}/m/signin`,
        isSignedOutPage: (pg: { body: string }) => pg.body.includes("Please Log In"),
      },
    ],
    getCredentials: async () => {
      credentialReads++;
      if (password === null) throw new Error("No MU account saved");
      return { username: "u6500000", password };
    },
  });
  return { session, credentialReads: () => credentialReads };
}

test("parallel warm-up signs in to every service with a single password login", async () => {
  const { session } = newSession();
  const status = await session.warm(["a", "b", "c"]);
  assert.deepEqual(status, { a: "signed in", b: "signed in", c: "signed in" });
  assert.equal(passwordPosts, 1);
  assert.equal((await session.request("b", "/b/grades")).body, "<p>b grades</p>");
});

test("a login page fetched before another request's login finished is not submitted again", async () => {
  const { session, credentialReads } = newSession();
  const status = await session.warm(["a", "slow"]);
  assert.deepEqual(status, { a: "signed in", slow: "signed in" });
  assert.equal(passwordPosts, 1);
  assert.equal(credentialReads(), 1);
});

test("an expired service session is renewed through AD FS SSO and the request replayed", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  spSessions.clear(); // the app forgot us, AD FS still remembers
  const page = await session.request("a", "/a/grades");
  assert.equal(page.body, "<p>a grades</p>");
  assert.equal(page.url, `${spOrigin}/a/grades`);
  assert.equal(passwordPosts, 1, "no second password login");
});

test("when the AD FS session also expired, the password is used again once", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  spSessions.clear();
  ssoValid.clear();
  assert.equal((await session.request("a", "/a/grades")).body, "<p>a grades</p>");
  assert.equal(passwordPosts, 2);
});

test("a wrong password is sent once and never retried", async () => {
  const { session, credentialReads } = newSession("wrong");
  const status = await session.warm(["a", "b", "c"]);
  for (const s of Object.values(status)) assert.match(s, /Incorrect user ID or password/);
  await assert.rejects(session.request("a", "/a/grades"), InvalidCredentialsError);
  assert.equal(passwordPosts, 1);
  assert.equal(credentialReads(), 1);
});

test("a failed sign-in nobody else waits on leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await assert.rejects(newSession(null).session.request("a", "/a/grades"), /No MU account saved/);
    await assert.rejects(newSession("wrong").session.request("a", "/a/grades"), InvalidCredentialsError);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("services on the same host keep separate sessions (no cookie clobbering)", async () => {
  const { session } = newSession();
  await session.warm(["a", "b"]);
  await session.resignIn("b"); // b gets a fresh ASP.NET_SessionId on the shared host
  const hitsBefore = idpHits;
  assert.equal((await session.request("a", "/a/grades")).body, "<p>a grades</p>");
  assert.equal(idpHits, hitsBefore, "a was still signed in; no trip through AD FS");
});

test("a service that answers 200 when signed out is detected by its probe and re-signed", async () => {
  const { session } = newSession();
  await session.warm(["p"]);
  assert.equal((await session.request("p", "/p/data")).body, `{"d":{"2026-12-01":[]}}`);
  assert.equal(await session.verifySignedIn("p"), false);
  spSessions.clear(); // server dropped the session; data now comes back empty with 200
  assert.equal((await session.request("p", "/p/data")).body, `{"d":{}}`);
  assert.equal(await session.verifySignedIn("p"), true);
  assert.equal((await session.request("p", "/p/data")).body, `{"d":{"2026-12-01":[]}}`);
  assert.equal(passwordPosts, 1);
});

test("a redirect to the app's own login page is treated as signed out and re-signed silently", async () => {
  const { session } = newSession();
  await session.warm(["m"]);
  spSessions.clear();
  const page = await session.request("m", "/m/grades");
  assert.equal(page.body, "<p>m grades</p>");
  assert.equal(passwordPosts, 1);
});

test("sign-out URLs are never followed", async () => {
  const { session } = newSession();
  await assert.rejects(session.request("a", "/a/Logout.aspx"), /Refusing to follow a sign-out URL/);
  await assert.rejects(session.navigate("a", `${idpOrigin}/adfs/oauth2/logout?x=1`), /Refusing/);
  await assert.rejects(session.request("e", `${spOrigin}/e/signout`), /Refusing to follow a sign-out URL/);
  assert.equal(logoutHits, 0);
});

test("an app's own redirect to the AD FS sign-out URL is not followed: its cookies are dropped, it signs in again and the GET is replayed once", async () => {
  const { session } = newSession();
  await session.warm(["a", "e"]);
  const oldSid = eLog.at(-1)!.sid; // the post-callback /e/home request carried the first app session
  expire("e"); // e-Payment's app session expired; AD FS SSO is still alive
  eLog = [];
  const page = await session.request("e", "/e/invoices");
  assert.equal(page.body, "<p>e invoices</p>");
  assert.equal(logoutHits, 0, "the sign-out URL was never requested");
  assert.equal(passwordPosts, 1, "silent re-sign-in through the kept AD FS cookie");
  assert.deepEqual(
    eLog.map((r) => [r.method, r.page]),
    [["GET", "invoices"], ["GET", "signin"], ["POST", "callback"], ["GET", "home"], ["GET", "invoices"]],
    "one refused answer, one sign-in, one replay",
  );
  assert.equal(eLog.find((r) => r.page === "signin")!.sid, undefined, "the expired app's cookies were dropped before signing in again");
  assert.notEqual(eLog.at(-1)!.sid, oldSid);
  // Another service on the same host was not touched.
  const hits = idpHits;
  assert.equal((await session.request("a", "/a/grades")).body, "<p>a grades</p>");
  assert.equal(idpHits, hits);
});

test("an app that redirects to the sign-out URL again after the fresh sign-in gives ServiceSessionLostError", async () => {
  const { session } = newSession();
  await session.warm(["e"]);
  eSignedOutPages = new Set(["invoices"]);
  eLog = [];
  await assert.rejects(session.request("e", "/e/invoices"), (e: Error) => e instanceof ServiceSessionLostError && /ended its session right after signing in/.test(e.message));
  assert.equal(logoutHits, 0);
  assert.equal(eLog.filter((r) => r.page === "invoices").length, 2, "the original request and exactly one replay");
  assert.equal(eLog.filter((r) => r.page === "signin").length, 1);

  // The sign-in itself lands on a page that answers the logout redirect: same typed error, nothing followed.
  eSignedOutPages.add("home");
  eLog = [];
  await assert.rejects(session.request("e", "/e/invoices"), ServiceSessionLostError);
  assert.equal(logoutHits, 0);
  assert.equal(passwordPosts, 1);
});

test("a postback with __VIEWSTATE or a session-bound URL is not replayed after the app session ended", async () => {
  const { session } = newSession();
  await session.warm(["e"]);
  expire("e");
  eLog = [];
  await assert.rejects(session.request("e", "/e/list", { form: { __VIEWSTATE: "old", __EVENTTARGET: "x" } }), SessionRenewedError);
  assert.deepEqual(eLog.filter((r) => r.page === "list").map((r) => r.method), ["POST"], "the stale form was posted once, not replayed");
  // The session is signed in again, so re-reading the page works without another sign-in.
  const signIns = eLog.filter((r) => r.page === "signin").length;
  assert.equal((await session.request("e", "/e/list")).body, "<p>e list</p>");
  assert.equal(eLog.filter((r) => r.page === "signin").length, signIns);

  expire("e");
  eLog = [];
  await assert.rejects(session.request("e", "/e/slip?Q=1", { sessionBound: true }), SessionRenewedError);
  assert.equal(eLog.filter((r) => r.page === "slip").length, 1);
  assert.equal(logoutHits, 0);
});

test("a postback or session-bound URL that came back through AD FS (no sign-out redirect) is not replayed either", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  expire("a"); // a's answer when signed out: 302 to its sign-in, through AD FS, back to /a/home
  aLog = [];
  await assert.rejects(session.request("a", "/a/list", { form: { __VIEWSTATE: "old", __EVENTTARGET: "x" } }), SessionRenewedError);
  assert.deepEqual(aLog.map((r) => [r.method, r.page]), [["POST", "list"], ["GET", "signin"], ["POST", "callback"], ["GET", "home"]], "signed in by the AD FS round trip; the stale form was not posted again");
  // The round trip already signed a in again: re-reading the page needs no further sign-in.
  const hits = idpHits;
  assert.equal((await session.request("a", "/a/list")).body, "<p>a list</p>");
  assert.equal(idpHits, hits);

  expire("a");
  aLog = [];
  await assert.rejects(session.request("a", "/a/slip?Q=1", { sessionBound: true }), SessionRenewedError);
  assert.equal(aLog.filter((r) => r.page === "slip").length, 1);
  assert.equal(passwordPosts, 1);
  assert.equal(logoutHits, 0);
});

test("concurrent requests that all find the app session gone share one re-sign-in and all replay", async () => {
  const { session } = newSession();
  await session.warm(["e"]);
  expire("e");
  eLog = [];
  const pages = await Promise.all(["invoices", "history", "receipts"].map((p) => session.request("e", `/e/${p}`)));
  assert.deepEqual(pages.map((p) => p.body), ["<p>e invoices</p>", "<p>e history</p>", "<p>e receipts</p>"]);
  assert.equal(eLog.filter((r) => r.page === "signin").length, 1, "one sign-in, not one per request");
  const fresh = eLog.find((r) => r.page === "home")!.sid;
  assert.ok(eLog.filter((r) => r.method === "GET" && r.page !== "home" && r.page !== "signin").slice(-3).every((r) => r.sid === fresh), "every replay used the one new app session");
  assert.equal(logoutHits, 0);
  assert.equal(passwordPosts, 1);
});

test("a JSON POST (no form state) is still replayed after a sign-out redirect", async () => {
  const { session } = newSession();
  await session.warm(["e"]);
  expire("e");
  eLog = [];
  assert.equal((await session.request("e", "/e/method", { json: { a: 1 } })).body, "<p>e method</p>");
  assert.deepEqual(eLog.filter((r) => r.page === "method").map((r) => r.method), ["POST", "POST"]);
});

test("signing in through a URL that redirects to sign-out is refused, not reported as signed in", async () => {
  const { session } = newSession();
  await assert.rejects(session.navigate("e", `${spOrigin}/e/invoices`), /Refusing to follow a sign-out URL/);
  assert.equal(logoutHits, 0);
});

test("requests cannot leave the service's origin", async () => {
  const { session } = newSession();
  await assert.rejects(session.request("a", "https://example.com/x"), /outside a/);
});

test("Moodle launch token is decoded and checked against the passport", () => {
  const wwwroot = "https://mycourses.ict.mahidol.ac.th";
  const sig = createHash("md5").update(`${wwwroot}abc`).digest("hex");
  const redirect = `moodlemobile://token=${Buffer.from(`${sig}:::TOKEN123:::priv`).toString("base64")}`;
  assert.equal(decodeLaunchToken(redirect, wwwroot, "abc"), "TOKEN123");
  assert.throws(() => decodeLaunchToken(redirect, wwwroot, "other"), /passport/);
});

test("forms in service content are never auto-submitted, even when they carry OIDC/SAML field names", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  spLog = [];
  const page = await session.request("a", "/a/notes.md");
  assert.match(page.body, /editsubmission/, "the file comes back as content");
  const notes2 = await session.request("a", "/a/notes2.html");
  assert.match(notes2.body, /log%6Fut/);
  assert.deepEqual(spLog, ["GET /a/notes.md", "GET /a/notes2.html"], "nothing was posted");
  assert.equal(logoutHits, 0);
});

test("the IdP's auto-submit form is only followed to the service's own origin", async () => {
  const { session } = newSession();
  await session.warm(["a"]); // AD FS SSO cookie exists
  spLog = [];
  await assert.rejects(session.signIn("foreign"), UnexpectedIdpPageError);
  assert.ok(!spLog.some((l) => l.startsWith("POST")), "the code was not posted to another origin");
});

test("percent-encoded sign-out URLs are refused, as a redirect and as a request", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  // The app's own redirect to an encoded sign-out URL is recognised (and reported, not followed).
  await assert.rejects(session.request("a", "/a/evil"), /log%6Fut, which was not followed/);
  await assert.rejects(session.request("a", "/a/evil2"), /which was not followed/);
  await assert.rejects(session.navigate("a", `${idpOrigin}/adfs/oauth2/log%6Fut`), /Refusing/);
  await assert.rejects(session.navigate("a", `${idpOrigin}/adfs%2Foauth2%2Flogout`), /Refusing/);
  assert.equal(logoutHits, 0);
});

test("sign-out URLs are recognised by endpoint, not by any substring", () => {
  const signOut = [
    "https://idp.mahidol.ac.th/adfs/oauth2/logout?post_logout_redirect_uri=x",
    "https://idp.mahidol.ac.th/adfs/oauth2/log%6Fut",
    "https://idp.mahidol.ac.th/adfs/oauth2/log%256Fut",
    "https://idp.mahidol.ac.th/adfs/oauth2/logout/",
    "https://idp.mahidol.ac.th/adfs/ls/?wa=wsignout1.0",
    "https://idp.mahidol.ac.th/adfs/ls/?wa=wsignoutcleanup1.0",
    "https://idp.mahidol.ac.th/adfs/ls/?wa=wsign%256Fut1.0",
    "https://academic.ict.mahidol.ac.th/Student/e-Registration/Logout.aspx",
    "https://mycourses.ict.mahidol.ac.th/login/logout.php?sesskey=abc",
    "https://mycourses.ict.mahidol.ac.th/admin/tool/mobile/logout.php",
    "https://mycourses.ict.mahidol.ac.th/auth/saml2/sp/saml2-logout.php/x",
    "https://x.test/simplesaml/saml2/idp/SingleLogoutService.php",
    "https://x.test/app/SignOut.aspx",
    "https://x.test/app/Default.aspx?logout=true",
    "https://x.test/app/OAuthCallback.aspx?action=signout",
  ];
  const notSignOut = [
    "https://mycourses.ict.mahidol.ac.th/pluginfile.php/1/mod_resource/content/1/logout.js",
    "https://mycourses.ict.mahidol.ac.th/pluginfile.php/1/mod_folder/content/2/Week9_SignOut_Flow.html",
    "https://mycourses.ict.mahidol.ac.th/pluginfile.php/1/mod_resource/content/1/Course_Design_Outline.txt",
    "https://mycourses.ict.mahidol.ac.th/pluginfile.php/1/mod_resource/content/1/dialog_output.py",
    "https://mycourses.ict.mahidol.ac.th/course/view.php?id=1&q=catalogoutline",
    "https://mycourses.ict.mahidol.ac.th/login/index.php",
    "https://idp.mahidol.ac.th/adfs/oauth2/authorize?post_logout_redirect_uri=x",
  ];
  for (const u of signOut) assert.equal(isSignOutUrl(u), true, u);
  for (const u of notSignOut) assert.equal(isSignOutUrl(u), false, u);
});

test("files whose names merely contain 'logout' or 'sign_out' are fetched", async () => {
  const { session } = newSession();
  for (const f of ["logout.js", "Week9_SignOut_Flow.html", "Course_Design_Outline.txt"]) {
    assert.equal((await session.request("a", `/a/files/${f}`)).body, "<p>a files</p>");
  }
});

test("a hop that never answers, or stalls mid-body, times out with an SsoError naming the host", async () => {
  const { session } = newSession(PASSWORD, 150);
  await session.warm(["a"]);
  const t0 = Date.now();
  await assert.rejects(session.request("a", "/a/hang"), (e: Error) => e instanceof SsoError && /did not answer within 0\.15 s/.test(e.message) && e.message.includes("127.0.0.1"));
  await assert.rejects(session.request("a", "/a/stall"), (e: Error) => e instanceof SsoError && /did not answer/.test(e.message));
  assert.ok(Date.now() - t0 < 3000);
});

test("an AD FS outage (5xx or its error page) is IdpUnavailableError, not a page for the student to complete", async () => {
  const { session } = newSession();
  for (const n of ["idpdown", "idperror"]) {
    await assert.rejects(
      session.signIn(n),
      (e: Error) => e instanceof IdpUnavailableError && !(e instanceof UnexpectedIdpPageError) && /try again later/.test(e.message),
      n,
    );
  }
  await assert.rejects(session.signIn("idpmfa"), (e: Error) => e instanceof UnexpectedIdpPageError && !(e instanceof IdpUnavailableError));
  assert.equal(passwordPosts, 0);
});

test("AD FS failing on the password POST (5xx or its error page) is IdpUnavailableError, and the password may be sent again", async () => {
  for (const n of ["postdown", "posterror"]) {
    const { session } = newSession();
    passwordPosts = 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await assert.rejects(
        session.signIn(n),
        (e: Error) => e instanceof IdpUnavailableError && !(e instanceof InvalidCredentialsError) && /try again later/.test(e.message),
        `${n} attempt ${attempt}`,
      );
      assert.equal(passwordPosts, attempt, `${n}: an outage is not a rejected password, so the next attempt sends it again`);
    }
    await session.signIn("a");
    assert.equal(passwordPosts, 3, `${n}: a later sign-in elsewhere is not blocked`);
  }
});

test("the request timeout covers the AD FS login POST and the auto-submitted hand-off to the service", async () => {
  const { session } = newSession(PASSWORD, 150);
  const t0 = Date.now();
  await assert.rejects(session.signIn("idphang"), (e: Error) => e instanceof SsoError && /did not answer within 0\.15 s \(POST \/adfs\/oauth2\/authorize\)/.test(e.message));
  await assert.rejects(session.signIn("cbhang"), (e: Error) => e instanceof SsoError && /did not answer within 0\.15 s \(POST \/cbhang\/callback\)/.test(e.message));
  assert.ok(Date.now() - t0 < 3000);
});

test("maxBytes reads only that much of the body and marks the page truncated", async () => {
  const { session } = newSession(PASSWORD, 2000);
  await session.warm(["a"]);
  const t0 = Date.now();
  const big = await session.request("a", "/a/big.txt", { maxBytes: 100 });
  assert.deepEqual([big.body, big.truncated], ["x".repeat(100), true]);
  assert.ok(Date.now() - t0 < 1500, "returned without waiting for the rest of the download");
  const whole = await session.request("a", "/a/thai.txt", { maxBytes: 9 });
  assert.deepEqual([whole.body, whole.truncated], ["กขค", undefined], "exactly at the limit is not truncated");
  const cut = await session.request("a", "/a/thai.txt", { maxBytes: 7 });
  assert.deepEqual([cut.body, cut.truncated], ["กข", true], "a character cut at the limit is dropped, not garbled");
  assert.equal((await session.request("a", "/a/x")).truncated, undefined);
});

test("a caller's abort signal cancels the request", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  const ac = new AbortController();
  const p = session.request("a", "/a/hang", { signal: ac.signal });
  setTimeout(() => ac.abort(new Error("client cancelled")), 50);
  await assert.rejects(p, /client cancelled/);
});

test("a late resignIn for a page from an already replaced session does not sign in again", async () => {
  const { session } = newSession();
  await session.warm(["a"]);
  const stale = await session.request("a", "/a/x");
  aLog = [];
  await session.resignIn("a", stale); // first caller to notice: replaces the session
  await session.resignIn("a", stale); // a concurrent caller that saw the same page, arriving late
  assert.equal(aLog.filter((r) => r.page === "signin").length, 1, "one sign-in, not one per caller");
  assert.equal((await session.request("a", "/a/x")).body, "<p>a x</p>");
});

test("exclusive runs one service's sequences one after another, even after a failure", async () => {
  const { session } = newSession();
  const order: string[] = [];
  let release!: () => void;
  const first = session.exclusive("a", async () => {
    order.push("first start");
    await new Promise<void>((r) => (release = r));
    order.push("first end");
    throw new Error("first failed");
  });
  const second = session.exclusive("a", async () => order.push("second"));
  const other = session.exclusive("b", async () => order.push("other service"));
  await other;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["first start", "other service"], "the same service waits; another service does not");
  release();
  await assert.rejects(first, /first failed/);
  await second;
  assert.deepEqual(order, ["first start", "other service", "first end", "second"]);
});

test("MyCourses recognises its own login page as signed out", () => {
  const mc = SERVICES.find((s) => s.name === "mycourses")!;
  assert.equal(mc.isSignedOutPage?.({ url: `${mc.origin}/login/index.php`, status: 200, body: "" }), true);
  assert.equal(mc.isSignedOutPage?.({ url: `${mc.origin}/my/`, status: 200, body: "" }), false);
});
