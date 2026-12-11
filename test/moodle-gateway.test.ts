import assert from "node:assert/strict";
import { Ajv } from "ajv";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Moodle, restArgs } from "../src/auth/moodle.ts";
import { MuSession } from "../src/auth/sso.ts";
import {
  exampleArgs,
  functionDocs,
  FUNCTIONS,
  MoodleGateway,
  NEVER_CALLED,
  refusal,
  validateArgs,
  WRITES_DISABLED,
} from "../src/moodle/gateway.ts";

test("REST args use PHP array notation, booleans as 1/0, and leave out nulls", () => {
  assert.deepEqual(
    restArgs({
      courseids: [3, 7],
      options: [{ name: "excludemodules", value: true }],
      events: { courseids: [5], eventids: [] },
      flag: false,
      sort: null,
      skip: undefined,
      text: "a&b c",
    }),
    [
      ["courseids[0]", "3"],
      ["courseids[1]", "7"],
      ["options[0][name]", "excludemodules"],
      ["options[0][value]", "1"],
      ["events[courseids][0]", "5"],
      ["flag", "0"],
      ["text", "a&b c"],
    ],
  );
  assert.throws(() => restArgs({ f: () => 1 }), /cannot send a function/);
});

// Mock MyCourses: mobile launch (token per launch) and REST server.php.
let mock: Server, origin = "";
let launches = 0;
let signIns = 0;
let signOutHits = 0;
/** Live MoodleSession cookies; clearing it is Moodle's 8 h session timeout. */
const moodleSessions = new Set<string>();
let revoked = new Set<string>();
const restBodies: URLSearchParams[] = [];

before(async () => {
  mock = createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    if (url.pathname === "/signin") {
      const sid = `m${++signIns}`;
      moodleSessions.add(sid);
      return res.writeHead(200, { "set-cookie": `MoodleSession=${sid}; Path=/` }).end("<p>home</p>");
    }
    if (url.pathname.startsWith("/adfs/")) {
      signOutHits++;
      return res.writeHead(200).end("<p>signed out</p>");
    }
    if (url.pathname === "/login/index.php") return res.writeHead(200).end("<p>Log in to the site</p>");
    if (url.pathname === "/admin/tool/mobile/launch.php") {
      // Signed out, Moodle redirects to its own login page and does not go to AD FS by itself.
      const sid = /MoodleSession=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
      if (!sid || !moodleSessions.has(sid)) return res.writeHead(303, { location: "/login/index.php" }).end();
      const sig = createHash("md5").update(origin + url.searchParams.get("passport")).digest("hex");
      const token = `tok${++launches}`;
      return res.writeHead(303, { location: `moodlemobile://token=${Buffer.from(`${sig}:::${token}`).toString("base64")}` }).end();
    }
    if (url.pathname === "/webservice/rest/server.php") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      restBodies.push(form);
      if (form.get("wsfunction") === "redirected") return res.writeHead(303, { location: "/adfs/oauth2/logout" }).end();
      res.writeHead(200, { "content-type": "application/json" });
      if (revoked.has(form.get("wstoken")!)) return res.end(JSON.stringify({ exception: "x", errorcode: "invalidtoken", message: "Invalid token" }));
      if (form.get("wsfunction") === "core_webservice_get_site_info") {
        return res.end(
          JSON.stringify({
            userpictureurl: `${origin}/tokenpluginfile.php/k3y/5/user/icon/f1?rev=2`,
            userprivateaccesskey: "k3y",
            advanced: [{ privatetoken: "p7t", note: '<img src="https://x.test/tokenpluginfile.php/k3y/9/a.png">' }],
            functions: [{ name: "core_course_get_contents" }, { name: "qtype_stack_validate_input" }, { name: "mod_assign_get_assignments" }],
          }),
        );
      }
      if (form.get("wsfunction") === "broken") return res.end("<html>oops</html>");
      return res.end(JSON.stringify({ echo: [...form].filter(([k]) => k !== "wstoken") }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
});
after(() => mock.close());

function newMoodle() {
  const session = new MuSession({
    services: [{ name: "mycourses", origin, signInUrl: `${origin}/signin` }],
    getCredentials: async () => assert.fail("no password login expected"),
  });
  return new Moodle(session);
}

test("Moodle.call posts nested args and gets a new token once when the old one is revoked", async () => {
  const moodle = newMoodle();
  await moodle.call("core_course_get_contents", { courseid: 5 });
  revoked = new Set(["tok1"]);
  const out = await moodle.call<{ echo: [string, string][] }>("mod_assign_get_assignments", { courseids: [5, 6], includenotenrolledcourses: false });
  assert.deepEqual(out.echo, [
    ["wsfunction", "mod_assign_get_assignments"],
    ["moodlewsrestformat", "json"],
    ["courseids[0]", "5"],
    ["courseids[1]", "6"],
    ["includenotenrolledcourses", "0"],
  ]);
  assert.equal(restBodies.at(-1)!.get("wstoken"), "tok2");
  revoked = new Set(["tok2", "tok3"]);
  await assert.rejects(moodle.call("core_course_get_contents", { courseid: 1 }), /Invalid token/, "retries only once");
  revoked = new Set();
});

test("a token fetch after the MoodleSession expired signs in to MyCourses again once and succeeds", async () => {
  const moodle = newMoodle();
  const before = signIns;
  await moodle.call("core_course_get_contents", { courseid: 1 }); // signs in, gets a token
  moodleSessions.clear(); // more than 8 h later
  revoked = new Set([restBodies.at(-1)!.get("wstoken")!]); // and the token was revoked, so a new one is needed
  const out = await moodle.call<{ echo: [string, string][] }>("core_course_get_contents", { courseid: 2 });
  assert.deepEqual(out.echo.at(-1), ["courseid", "2"]);
  assert.equal(signIns - before, 2, "one fresh sign-in after the login-page redirect");
  revoked = new Set();
});

test("Moodle replies never carry bearer keys: key fields are dropped and tokenpluginfile URLs lose the key", async () => {
  const info = await newMoodle().call<Record<string, unknown>>("core_webservice_get_site_info");
  assert.doesNotMatch(JSON.stringify(info), /k3y|p7t|tokenpluginfile/);
  assert.equal(info.userpictureurl, `${origin}/pluginfile.php/5/user/icon/f1?rev=2`);
  assert.deepEqual(info.advanced, [{ note: '<img src="https://x.test/pluginfile.php/9/a.png">' }]);
  assert.equal((info.functions as unknown[]).length, 3);
});

test("a non-JSON Moodle reply is a clear error", async () => {
  await assert.rejects(newMoodle().call("broken"), /not a JSON reply/);
});

test("a redirect from the REST endpoint is refused, never followed (it could lead to a sign-out URL)", async () => {
  await assert.rejects(newMoodle().call("redirected"), /redirected \(HTTP 303\)/);
  assert.equal(signOutHits, 0, "the redirect target was requested");
});

test("refusals: unknown, *_view_*, message sends, and writes unless enabled", () => {
  assert.match(refusal("no_such_function", false)!, /not in the Moodle .* catalog/);
  assert.match(refusal("mod_assign_view_assign", true)!, /log a view/);
  assert.match(refusal("core_message_send_instant_messages", true)!, /never sends messages/);
  assert.equal(refusal("mod_assign_save_submission", false), `mod_assign_save_submission is a write function: ${WRITES_DISABLED}.`);
  assert.equal(refusal("mod_assign_save_submission", true), undefined);
  assert.equal(refusal("core_calendar_get_calendar_monthly_view", false), undefined, "_view at the end is a read");
  assert.equal(refusal("mod_assign_get_assignments", false), undefined);
});

test("functions typed read that write or expose credentials are refused even with writes enabled", () => {
  const names = [
    "core_course_set_favourite_courses",
    "mod_quiz_get_attempt_data",
    "tool_mobile_get_tokens_for_qr_login",
    "core_calendar_get_calendar_export_token",
    "mod_lti_get_tool_launch_data",
    "tool_mobile_get_content",
    "core_h5p_get_trusted_h5p_file",
  ];
  for (const name of names) {
    assert.equal(FUNCTIONS[name].type, "read", `${name} is mislabelled read in functions.json`);
    assert.match(refusal(name, true)!, new RegExp(`^${name} is refused: `));
  }
  for (const name of Object.keys(NEVER_CALLED)) assert.ok(FUNCTIONS[name], `${name} is in the catalog`);
  assert.match(refusal("tool_mobile_call_external_functions", true)!, /without the gateway's checks/);
});

test("every catalog schema compiles, and args are coerced, defaulted and checked", () => {
  for (const name of Object.keys(FUNCTIONS)) validateArgs(name, {});
  assert.deepEqual(validateArgs("mod_assign_get_assignments", { courseids: ["5", 6], includenotenrolledcourses: "true" }), {
    args: { courseids: [5, 6], capabilities: [], includenotenrolledcourses: true },
  });
  // Moodle's object params default to an empty PHP array; that must not fail as "must be object".
  const cal = validateArgs("core_calendar_get_calendar_events", {});
  assert.ok("args" in cal && typeof cal.args.events === "object" && !Array.isArray(cal.args.events));
  assert.deepEqual(validateArgs("mod_assign_get_assignments", { courseids: ["x"], extra: 1 }), {
    errors: ['args: unknown parameter "extra"', "args.courseids.0: must be integer,null"],
  });
  assert.deepEqual(validateArgs("core_course_get_enrolled_courses_by_timeline_classification", {}), {
    errors: ['args: missing required parameter "classification"'],
  });
});

test("every Moodle return schema compiles", () => {
  const ajv = new Ajv({ strict: false, allowUnionTypes: true });
  for (const [name, fn] of Object.entries(FUNCTIONS)) {
    if (fn.returns) assert.doesNotThrow(() => ajv.compile(fn.returns!), `${name} returns`);
  }
});

test("example args hold the required fields with typed placeholders", () => {
  assert.deepEqual(exampleArgs(FUNCTIONS.core_course_get_enrolled_courses_by_timeline_classification.params), { classification: "<alpha>" });
  assert.deepEqual(exampleArgs(FUNCTIONS.core_course_get_contents.params), { courseid: 0 });
});

test("the gateway refuses before any network call and checks the site's grant", async () => {
  const calls: string[] = [];
  const gateway = new MoodleGateway(
    {
      async call<T>(name: string) {
        calls.push(name);
        return (name === "core_webservice_get_site_info" ? { functions: [{ name: "mod_assign_get_assignments" }] } : { ok: 1 }) as T;
      },
    },
    { allowWrites: false },
  );
  await assert.rejects(gateway.call("mod_assign_save_submission", {}), /writes are not enabled in this release/);
  await assert.rejects(gateway.call("mod_assign_get_assignments", { courseids: "x" }), /Invalid arguments/);
  assert.deepEqual(calls, []);
  await assert.rejects(gateway.call("core_course_get_contents", { courseid: 1 }), /not granted/);
  assert.deepEqual(await gateway.call("mod_assign_get_assignments", { courseids: [1] }), { ok: 1 });
  assert.deepEqual(calls, ["core_webservice_get_site_info", "mod_assign_get_assignments"], "site info fetched once");
});

test("function docs render parameters and returns", () => {
  const doc = functionDocs("mod_assign_get_assignments");
  assert.match(doc, /^Moodle web-service function `mod_assign_get_assignments` \(\*\*read\*\*\)/);
  assert.match(doc, /\| `courseids` \| integer \(int\)\[\] \| no \| \[\] \| 0 or more course ids \|/);
  assert.match(doc, /\n- `courses`: object\[\]/);
  assert.match(doc, /\n {2}- `id`: integer \(int\)/);
});
