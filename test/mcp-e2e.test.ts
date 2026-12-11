import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SERVICES, STATUS_PROBES } from "../src/auth/services.ts";
import type { Credentials } from "../src/auth/sso.ts";
import { FUNCTIONS } from "../src/moodle/gateway.ts";
import { createServer, RESULT_LIMIT, truncate } from "../src/server.ts";

// Offline end to end: a real MCP client drives createServer() over the in-memory transport, and
// MyCourses is a local mock (mobile launch, REST server.php, attendance.php). All data is synthetic.
const PLUGINS = ["mod_questionnaire_submit_questionnaire_response", "qtype_coderunner_run_in_sandbox", "qtype_stack_validate_input"];
const GRANTED = [...Object.keys(FUNCTIONS), ...PLUGINS];
const COURSES = [
  { id: 101, shortname: "691_ITXX101", fullname: "Synthetic Course One" },
  { id: 102, shortname: "691_ITYY202", fullname: "Synthetic Course Two" },
  { id: 900, shortname: "ICT Announcement", fullname: "ICT Announcement" },
];
const ATTENDANCE_101 = `<html><body><div id="region-main"><div><a href="view.php?id=101">back</a>
  <table class="table table-striped"><thead><tr><th>No.</th><th>Date</th><th>Status</th></tr></thead><tbody>
  <tr><td>1</td><td>03-Aug-2026</td><td align="center"><span class="bg-success text-white">&nbsp;&nbsp;Attend&nbsp;&nbsp; </span></td></tr>
  <tr><td>2</td><td>10-Aug-2026</td><td align="center"><span class="bg-danger text-white">&nbsp;&nbsp;Absent&nbsp;&nbsp; </span></td></tr>
  <tr><td>3</td><td>17-Aug-2026</td><td align="center"><span> - </span></td></tr>
  </tbody></table></div></div></body></html>`;

let mock: Server, origin = "";
// Services turned off in config point here; every request it receives is a failure.
let offLimits: Server, offLimitsOrigin = "";
const offLimitsHits: string[] = [];
let flakyDown = true;
const restCalls: string[] = [];
// mu_status checks: every request the mock sees, sign-ins, and how many more times /my/ answers signed out.
const mockHits: string[] = [];
let signIns = 0;
let dashboardSignedOut = 0;

before(async () => {
  mock = createHttpServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    mockHits.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/signin") {
      signIns++;
      return res.writeHead(200).end("<p>Dashboard</p>");
    }
    if (url.pathname === "/my/") {
      if (dashboardSignedOut > 0 && dashboardSignedOut--) return res.writeHead(303, { location: "/login/index.php" }).end();
      return res.writeHead(200).end('<body id="page-my-index"><p>Dashboard</p></body>');
    }
    // A WebForms app whose session is gone (its home redirects to its own login page) and one that is signed in.
    if (url.pathname === "/ces/MainStd.aspx") return res.writeHead(302, { location: "/ces/Default.aspx" }).end();
    if (url.pathname === "/ces/Default.aspx") return res.writeHead(200).end('<a id="lkbOAuthLogin">Log in</a>');
    if (url.pathname === "/SelectSubject/Menu.aspx") return res.writeHead(200).end('<span id="ContentPlaceHolder1_lbStdId">synthetic</span>');
    if (url.pathname === "/login/index.php") return res.writeHead(200).end('<body id="page-login-index"><form></form></body>');
    if (url.pathname === "/flaky-signin") return flakyDown ? req.socket.destroy() : res.writeHead(200).end("<p>Dashboard</p>");
    if (url.pathname === "/admin/tool/mobile/launch.php") {
      const sig = createHash("md5").update(origin + url.searchParams.get("passport")).digest("hex");
      return res.writeHead(303, { location: `moodlemobile://token=${Buffer.from(`${sig}:::synthetic-token`).toString("base64")}` }).end();
    }
    if (url.pathname === "/webservice/rest/server.php") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const fn = form.get("wsfunction")!;
      restCalls.push(fn);
      res.writeHead(200, { "content-type": "application/json" });
      if (form.get("wstoken") !== "synthetic-token") return res.end(JSON.stringify({ exception: "x", errorcode: "invalidtoken" }));
      if (fn === "core_webservice_get_site_info") return res.end(JSON.stringify({ functions: GRANTED.map((name) => ({ name, version: "1" })) }));
      if (fn === "core_course_get_enrolled_courses_by_timeline_classification") return res.end(JSON.stringify({ courses: COURSES }));
      return res.end(JSON.stringify({ received: [...form].filter(([k]) => k !== "wstoken") }));
    }
    if (url.pathname === "/course/attendance.php") {
      if (url.searchParams.get("id") === "101") return res.writeHead(200, { "content-type": "text/html" }).end(ATTENDANCE_101);
      return res.writeHead(303, { location: `/course/view.php?id=${url.searchParams.get("id")}` }).end();
    }
    if (url.pathname === "/course/view.php") return res.writeHead(200).end("<p>course</p>");
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  offLimits = createHttpServer((req, res) => {
    offLimitsHits.push(req.url!);
    res.writeHead(500).end();
  });
  await new Promise<void>((r) => offLimits.listen(0, "127.0.0.1", r));
  offLimitsOrigin = `http://127.0.0.1:${(offLimits.address() as AddressInfo).port}`;
});
after(() => {
  mock.close();
  offLimits.close();
});

/**
 * The real service list with mycourses (and any of `on`) on the mock and every other service on
 * the off-limits server; config turns off all but mycourses and `on`, so createServer builds the
 * session the way it does in production.
 */
async function connect(
  signInPath = "/signin",
  advanced?: { moodle?: boolean; public?: boolean },
  opts: { on?: string[]; idpOrigin?: string; getCredentials?: () => Promise<Credentials> } = {},
) {
  const on = new Set(["mycourses", ...(opts.on ?? [])]);
  const services = SERVICES.map((s) =>
    on.has(s.name) ? { ...s, origin, signInUrl: `${origin}${signInPath}` } : { ...s, origin: offLimitsOrigin, signInUrl: `${offLimitsOrigin}/${s.name}/signin` },
  );
  const config = { services: Object.fromEntries(SERVICES.map((s) => [s.name, on.has(s.name)])), advanced };
  const server = createServer(config, {
    services,
    idpOrigin: opts.idpOrigin,
    getCredentials: opts.getCredentials ?? (async () => assert.fail("no password login expected")),
  });
  const client = new Client({ name: "e2e", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  await client.listTools(); // the client validates structuredContent against the listed output schemas
  return client;
}

type Result = Awaited<ReturnType<Client["callTool"]>> & { content: { type: string; text: string }[] };
const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;

test("tools/list is exactly the four catalog tools, all read-only", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(tools.map((t) => t.name), ["mu_status", "mu_search", "mu_describe", "mu_call"]);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object", t.name);
    assert.equal(t.annotations?.readOnlyHint, true, t.name);
  }
  // mu_search lists moodle.* from the MyCourses grant, which signs in: not closed-world.
  assert.equal(byName.mu_search.annotations?.openWorldHint, true);
  assert.equal(byName.mu_describe.annotations?.openWorldHint, false);
  assert.match(byName.mu_search.description!, /Search first, then mu_describe the best match, then mu_call it/);
  assert.deepEqual(byName.mu_search.inputSchema.required, ["query"]);
  assert.deepEqual(byName.mu_describe.inputSchema.required, ["id"]);
  assert.deepEqual(byName.mu_call.inputSchema.required, ["id"]);
});

test("operations are resources: an index, a template with list and id completion", async () => {
  const client = await connect();
  const { resourceTemplates } = await client.listResourceTemplates();
  assert.deepEqual(resourceTemplates.map((t) => t.uriTemplate), ["mu-ict://ops/{id}"]);
  const restBefore = restCalls.length;
  const { resources } = await client.listResources();
  const uris = new Set(resources.map((r) => r.uri));
  assert.ok(uris.has("mu-ict://ops"));
  assert.ok(uris.has("mu-ict://ops/mycourses.attendance"));
  assert.ok(![...uris].some((u) => u.startsWith("mu-ict://ops/moodle.")), "the list never fetches the Moodle grant");
  const done = await client.complete({ ref: { type: "ref/resource", uri: "mu-ict://ops/{id}" }, argument: { name: "id", value: "moodle.mod_assign_get_a" } });
  assert.deepEqual(done.completion.values, ["moodle.mod_assign_get_assignments"]);
  const viewDone = await client.complete({ ref: { type: "ref/resource", uri: "mu-ict://ops/{id}" }, argument: { name: "id", value: "moodle.mod_forum_" } });
  assert.ok(viewDone.completion.values.includes("moodle.mod_forum_get_forum_discussions"));
  assert.ok(!viewDone.completion.values.some((id) => /_view_/.test(id)), "view functions are not operations");
  assert.deepEqual(restCalls.slice(restBefore), [], "listing and completion sent no REST request");

  const page = (await client.readResource({ uri: "mu-ict://ops/moodle.mod_forum_get_forum_discussions" })).contents[0] as { mimeType: string; text: string };
  assert.equal(page.mimeType, "text/markdown");
  assert.match(page.text, /^# moodle.mod_forum_get_forum_discussions: /);
  assert.match(page.text, /\| `forumid` \| integer \(int\) \| yes \|/);
  assert.match(page.text, /## Example mu_call\n\n```json\n\{"id":"moodle.mod_forum_get_forum_discussions","args":\{"forumid":0\}\}/);

  const index = (await client.readResource({ uri: "mu-ict://ops" })).contents[0] as { text: string };
  assert.match(index.text, /## mycourses\n\n(- .*\n)*- \[mycourses.attendance\]\(mu-ict:\/\/ops\/mycourses.attendance\) \(read\)/);
  assert.ok(index.text.indexOf("## mycourses") < index.text.indexOf("## moodle"), "curated platforms first");

  await assert.rejects(client.readResource({ uri: "mu-ict://ops/nope.nothing" }), /Unknown operation/);
});

test("mu_search finds curated operations first; mu_describe explains one", async () => {
  const client = await connect();
  const s = await call(client, "mu_search", { query: "was I absent from class", limit: 5 });
  const results = (s.structuredContent as { results: { id: string; kind: string }[] }).results;
  assert.equal(results[0].id, "mycourses.attendance");
  assert.match(s.content[0].text, /^mycourses.attendance \(read\): Class attendance\./);

  const forum = await call(client, "mu_search", { query: "forum discussions", platform: "moodle", limit: 3 });
  assert.equal(forum.isError, undefined, forum.content[0]?.text);
  assert.equal((forum.structuredContent as { results: { id: string }[] }).results[0].id, "moodle.mod_forum_get_forum_discussions");

  const d = await call(client, "mu_describe", { id: "mycourses.attendance" });
  const desc = d.structuredContent as { kind: string; input: { properties: object }; output: { type: string }; example: unknown; docs: string };
  assert.equal(desc.kind, "read");
  assert.ok("course" in desc.input.properties);
  assert.equal(desc.output.type, "object");
  assert.deepEqual(desc.example, { id: "mycourses.attendance", args: {} });
  assert.match(d.content[0].text, /not that the student was absent/);

  const write = await call(client, "mu_describe", { id: "moodle.mod_assign_save_submission" });
  assert.match((write.structuredContent as { refused: string }).refused, /writes are not enabled in this release/);
  const plugin = await call(client, "mu_describe", { id: "moodle.qtype_stack_validate_input" });
  assert.equal(plugin.isError, true);
  assert.match(plugin.content[0].text, /plugin function without a schema/);
});

test("mu_call refuses writes, *_view_*, message sends, unknown ids and bad args without calling Moodle", async () => {
  const client = await connect();
  const before = restCalls.length;
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["moodle.mod_assign_save_submission", { assignmentid: 1, plugindata: {} }, /write operation: writes are not enabled in this release; do it on the MyCourses website instead/],
    ["moodle.mod_forum_view_forum", { forumid: 1 }, /log a view/],
    ["moodle.core_message_send_instant_messages", { messages: [] }, /never sends messages/],
    ["moodle.core_course_set_favourite_courses", { courses: [{ id: 101, favourite: 1 }] }, /starred courses \(a write that Moodle types as read\)/],
    ["moodle.tool_mobile_get_tokens_for_qr_login", {}, /mints a new web-service token/],
    ["moodle.qtype_coderunner_run_in_sandbox", {}, /not in the Moodle .* catalog/],
    ["portal.nothing", {}, /Unknown operation portal.nothing/],
    ["moodle.mod_assign_get_submission_status", { assignid: "abc", bogus: 1 }, /Invalid arguments[\s\S]*unknown parameter "bogus"[\s\S]*args.assignid: must be integer/],
    ["mycourses.attendance", { course: 5, extra: true }, /Invalid arguments for mycourses.attendance[\s\S]*unknown parameter "extra"/],
  ];
  for (const [id, args, message] of cases) {
    const r = await call(client, "mu_call", { id, args });
    assert.equal(r.isError, true, id);
    assert.match(r.content[0].text, message, id);
  }
  assert.deepEqual(restCalls.slice(before), [], "no REST request was sent");
});

test("mu_search platform accepts any case and service names, and names the platforms when it knows none", async () => {
  const client = await connect("/signin", undefined, { on: ["e-registration", "course-evaluation"] });
  const platformsOf = (r: Result) => new Set((r.structuredContent as { results: { id: string }[] }).results.map((x) => x.id.split(".")[0]));
  for (const [platform, query, expected] of [
    ["MyCourses", "attendance", "mycourses"],
    ["e-registration", "registration", "eregistration"],
    ["course-evaluation", "evaluation", "ces"],
    ["Moodle", "forum discussions", "moodle"],
  ]) {
    const r = await call(client, "mu_search", { query, platform, limit: 5 });
    assert.equal(r.isError, undefined, `${platform}: ${r.content[0]?.text}`);
    assert.deepEqual([...platformsOf(r)], [expected], platform);
  }
  const unknown = await call(client, "mu_search", { query: "grades", platform: "registrar" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown platform "registrar"\. Platforms: .*mycourses.*eregistration.*moodle/);
});

test("mu_call refuses arguments put next to id instead of dropping them", async () => {
  const client = await connect();
  const before = restCalls.length;
  for (const args of [{ id: "mycourses.attendance", course: 101 }, { id: "moodle.core_calendar_get_action_events_by_courses", courseids: [101], args: {} }]) {
    const r = await call(client, "mu_call", args);
    assert.equal(r.isError, true, r.content[0]?.text);
    assert.match(r.content[0].text, /mu_call takes only "id" and "args"; got "c\w+" next to them\. Put operation arguments inside args: \{"id":/);
  }
  const r = await call(client, "mu_call", { id: "mycourses.attendance", course: 101 });
  assert.match(r.content[0].text, /"args":\{"course":101\}/);
  assert.deepEqual(restCalls.slice(before), [], "nothing was called");
});

test("mu_call refuses a result over RESULT_LIMIT and cuts long text while structuredContent stays complete", async () => {
  const client = await connect();
  const search = (criteriavalue: string) =>
    call(client, "mu_call", { id: "moodle.core_course_search_courses", args: { criterianame: "search", criteriavalue } });

  const huge = await search("x".repeat(RESULT_LIMIT + 50_000));
  assert.equal(huge.isError, true);
  assert.match(huge.content[0].text, new RegExp(`characters of JSON, over the ${RESULT_LIMIT} limit\\. Narrow the call`));

  const long = "x".repeat(30_000);
  const r = await search(long);
  assert.equal(r.isError, undefined, r.content[0]?.text.slice(0, 200));
  const received = new Map((r.structuredContent as { received: [string, string][] }).received);
  assert.equal(received.get("criteriavalue"), long, "structuredContent is complete");
  const text = r.content[0].text;
  assert.ok(text.length < 21_000, String(text.length));
  assert.match(text, /…\[truncated: showing 20000 of \d+ characters\. .*otherwise narrow the call/);
});

test("truncate never splits a surrogate pair at the cut", () => {
  const cut = truncate(`${"a".repeat(9)}😀b`, 10);
  assert.ok(cut.startsWith(`${"a".repeat(9)}\n…[truncated: showing 9 of 12 characters`), cut);
  assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, "no lone high surrogate");
  assert.ok(truncate(`${"a".repeat(8)}😀b`, 10).startsWith(`${"a".repeat(8)}😀\n`));
  assert.equal(truncate("short", 10), "short");
});

test("services turned off in config are never contacted", async () => {
  const client = await connect("/signin", undefined, { on: ["myprofile"] });
  const status = JSON.parse((await call(client, "mu_status", {})).content[0].text);
  assert.deepEqual(Object.keys(status).sort(), ["mycourses", "myprofile"]);
  const courses = await call(client, "mu_call", { id: "mycourses.courses", args: {} }); // signs in to the warm services
  assert.equal(courses.isError, undefined, courses.content[0]?.text);
  for (const [id, service] of [["portal.timetable", "portal"], ["epayment.invoices", "e-payment"]]) {
    const r = await call(client, "mu_call", { id, args: {} });
    assert.equal(r.isError, true, id);
    assert.match(r.content[0].text, new RegExp(`needs the ${service} service, which is turned off; the student can enable it with \`npx mu-ict-mcp setup\``));
  }
  assert.deepEqual(offLimitsHits, [], "no request reached a service turned off in config");
});

test("mu_status does not send a rejected password again until the saved one changes", async () => {
  // A mock AD FS that rejects every password, and a MyCourses that sends every visitor to it.
  let passwordPosts = 0;
  const LOGIN = `<form method="post" action="/adfs/ls/"><input name="UserName"><input name="Password" type="password"></form>`;
  const idp = createHttpServer((req, res) => {
    if (req.method === "POST") {
      passwordPosts++;
      return res.end(LOGIN.replace("<form", '<span id="errorText">Incorrect user ID or password</span><form'));
    }
    res.end(LOGIN);
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const idpOrigin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const sp = createHttpServer((req, res) => res.writeHead(302, { location: `${idpOrigin}/adfs/ls/?client_id=x` }).end());
  await new Promise<void>((r) => sp.listen(0, "127.0.0.1", r));
  const spOrigin = `http://127.0.0.1:${(sp.address() as AddressInfo).port}`;
  try {
    const saved = { username: "u", password: "stale" };
    const services = SERVICES.map((s) => ({ ...s, origin: spOrigin, signInUrl: `${spOrigin}/signin` }));
    const server = createServer({ services: Object.fromEntries(SERVICES.map((s) => [s.name, s.name === "mycourses"])) }, {
      services,
      idpOrigin,
      getCredentials: async () => ({ ...saved }),
    });
    const client = new Client({ name: "e2e", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);

    for (let i = 1; i <= 4; i++) {
      const r = JSON.parse((await call(client, "mu_status", {})).content[0].text);
      assert.match(r.mycourses, /Incorrect user ID or password\. Not retrying/, `call ${i}`);
      assert.equal(passwordPosts, 1, `call ${i} sent the rejected password again`);
    }
    saved.password = "changed in setup";
    await call(client, "mu_status", {});
    assert.equal(passwordPosts, 2, "a changed password is tried once");
    await call(client, "mu_status", {});
    assert.equal(passwordPosts, 2);
  } finally {
    idp.close();
    sp.close();
  }
});

test("mu_call runs a Moodle function with coerced, nested args", async () => {
  const client = await connect();
  const r = await call(client, "mu_call", {
    id: "moodle.core_calendar_get_action_events_by_courses",
    args: { courseids: ["101", 102], timesortfrom: 1754179200 },
  });
  assert.equal(r.isError, undefined, r.content[0]?.text);
  const received = new Map((r.structuredContent as { received: [string, string][] }).received);
  assert.equal(received.get("wsfunction"), "core_calendar_get_action_events_by_courses");
  assert.equal(received.get("courseids[0]"), "101");
  assert.equal(received.get("courseids[1]"), "102");
  assert.equal(received.get("timesortfrom"), "1754179200");
  assert.equal(received.get("limitnum"), "10", "schema default filled in");
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
});

test("mu_call runs mycourses.courses and mycourses.attendance against the mock MyCourses", async () => {
  const client = await connect();
  const c = await call(client, "mu_call", { id: "mycourses.courses", args: {} });
  assert.equal(c.isError, undefined, c.content[0]?.text);
  const list = c.structuredContent as { newestSemester: unknown; courses: { id: number; code: string | null; siteSpace: boolean }[] };
  assert.deepEqual(list.newestSemester, { code: "691", label: "1/2026" });
  assert.deepEqual(list.courses.map((x) => [x.id, x.code, x.siteSpace]), [[101, "ITXX101", false], [102, "ITYY202", false], [900, null, true]]);

  const r = await call(client, "mu_call", { id: "mycourses.attendance", args: {} });
  assert.equal(r.isError, undefined, r.content[0]?.text);
  const out = r.structuredContent as {
    semester: { code: string; label: string };
    courses: { code: string; counts: Record<string, number>; percent: number | null; lastRecordedDate: string }[];
    errors: { code: string; error: string }[];
  };
  assert.deepEqual(out.semester, { code: "691", label: "1/2026" });
  assert.equal(out.courses.length, 1);
  assert.equal(out.courses[0].code, "ITXX101");
  assert.deepEqual(out.courses[0].counts, { attend: 1, late: 0, leave: 0, absent: 1, unrecorded: 1 });
  assert.equal(out.courses[0].percent, 50);
  assert.equal(out.courses[0].lastRecordedDate, "2026-08-10");
  assert.deepEqual(out.errors, [{ code: "ITYY202", error: "MyCourses has no attendance page for this course (redirected to /course/view.php)." }]);
  assert.match(r.content[0].text, /^Attendance, semester 1\/2026 \(691\)/);

  const one = await call(client, "mu_call", { id: "mycourses.attendance", args: { course: "ITYY202" } });
  assert.equal(one.isError, true);
  assert.match(one.content[0].text, /no attendance page/);
});

test("mu_status reports sign-in per enabled service", async () => {
  const client = await connect();
  const r = await call(client, "mu_status", {});
  assert.deepEqual(JSON.parse(r.content[0].text), { mycourses: "signed in" });
});

test("mu_status checks again on every call instead of repeating the first result", async () => {
  const client = await connect("/flaky-signin");
  const down = JSON.parse((await call(client, "mu_status", {})).content[0].text);
  assert.notEqual(down.mycourses, "signed in");
  flakyDown = false;
  assert.deepEqual(JSON.parse((await call(client, "mu_status", {})).content[0].text), { mycourses: "signed in" });
});

test("mu_status signs in again when the MyCourses dashboard shows the login page", async () => {
  const client = await connect();
  await call(client, "mu_status", {});
  const before = signIns;
  dashboardSignedOut = 1;
  assert.deepEqual(JSON.parse((await call(client, "mu_status", {})).content[0].text), { mycourses: "signed in" });
  assert.equal(signIns, before + 1, "one fresh sign-in after the dashboard showed the login page");
});

test("mu_status does not report signed in when the home page stays signed out", async () => {
  const client = await connect();
  dashboardSignedOut = Infinity;
  try {
    const r = JSON.parse((await call(client, "mu_status", {})).content[0].text);
    assert.match(r.mycourses, /still signed out after signing in again/);
  } finally {
    dashboardSignedOut = 0;
  }
});

test("mu_status checks WebForms apps on their home page, not by sign-in alone", async () => {
  const client = await connect("/signin", undefined, { on: ["course-evaluation", "subject-selection"] });
  const start = mockHits.length;
  const r = JSON.parse((await call(client, "mu_status", {})).content[0].text);
  assert.equal(r["subject-selection"], "signed in");
  // CES answers its home page with its login page (200, no error): one fresh sign-in, then reported.
  assert.match(r["course-evaluation"], /^Not signed in: \/ces\/MainStd\.aspx still did not show the signed-in page/);
  const hits = mockHits.slice(start);
  assert.equal(hits.filter((h) => h === "GET /ces/MainStd.aspx").length, 2);
  assert.ok(hits.every((h) => h.startsWith("GET ")), `mu_status only reads: ${hits.join(", ")}`);
});

test("mu_status says a service without a status page was not checked", async () => {
  const server = createServer({ services: {} }, {
    services: [{ name: "extra", origin, signInUrl: `${origin}/signin` }],
    getCredentials: async () => assert.fail("no password login expected"),
  });
  const client = new Client({ name: "e2e", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const r = JSON.parse((await call(client, "mu_status", {})).content[0].text);
  assert.deepEqual(r, { extra: "sign-in completed; not checked (no status page known for this service)" });
});

test("every service has a status page that is a plain read of its home, never a page that ends a session", () => {
  for (const s of SERVICES) {
    const probe = STATUS_PROBES[s.name];
    assert.ok(probe, `${s.name} has a status page`);
    assert.doesNotMatch(probe.path, /default\.aspx|error\.aspx|oauthcallback|log_?out|sign_?out|\/mod\/|view\.php/i, s.name);
    assert.ok(probe.signedIn.length > 0, s.name);
  }
});

test("advanced switches off: mu_search leaves out moodle.* and public.*, mu_describe and mu_call explain", async () => {
  const client = await connect("/signin", { moodle: false, public: false });
  const restBefore = restCalls.length;
  const found = await call(client, "mu_search", { query: "assignments lecturer email", limit: 50 });
  const ids = (found.structuredContent as { results: { id: string }[] }).results.map((r) => r.id);
  assert.ok(ids.length > 0);
  assert.ok(!ids.some((id) => id.startsWith("moodle.") || id.startsWith("public.")), ids.join(", "));
  assert.equal(restCalls.length, restBefore, "no Moodle grant fetched");
  for (const [tool, id] of [["mu_describe", "moodle.mod_assign_get_assignments"], ["mu_call", "public.staff"]] as const) {
    const r = await call(client, tool, { id });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /is turned off in setup \(Advanced: .*npx mu-ict-mcp setup/);
  }
});
