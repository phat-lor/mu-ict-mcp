// Run after npm run build. Real child process, JSON-RPC, SDK, gateway, parsers
// and serializers. Replace only upstream fetch with deterministic synthetic replies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { OPERATIONS } from "../../dist/catalog/index.js";

const dir = await mkdtemp(join(tmpdir(), "mu-ict-stdio-"));
const client = new Client({ name: "fixture-client", version: "1" });
const transport = new StdioClientTransport({ command: process.execPath,
  args: ["--import", "./scripts/e2e/university-fixture.mjs", "dist/cli.js", "serve"],
  env: { MU_ICT_CONFIG_DIR: dir, PATH: process.env.PATH } });
const call = (name, args) => client.callTool({ name, arguments: args });
const invoke = (id, args) => call("mu_call", { id, args });
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const overrides = {
  "eregistration.registration": { semester: "692" },
  "epayment.invoices": { semester: "692" },
  "epayment.invoice_detail": { semester: "692", row: 1 },
  "myprofile.gpa_what_if": { add: [{ credit: 3, grade: "B" }] },
  "mycourses.course_outline": { semester: "691", comparePlan: true },
  "portal.timetable": { from: "2026-09-10", to: "2026-09-10" },
  "public.study_plan": { course: "ITCS214" },
};
try {
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ["mu_call","mu_describe","mu_search","mu_status"]);
  const status = JSON.parse((await call("mu_status", {})).content[0].text);
  assert.deepEqual(Object.values(status), Array(7).fill("signed in"));
  assert.ok((await call("mu_search", { query: "attendance" })).content[0].text.includes("mycourses.attendance"));
  const results = {};
  const failed = [];
  const scenarios = [
    ...OPERATIONS.map(op => [op.id, overrides[op.id] ?? op.examples[0]]),
    ["moodle.core_course_get_enrolled_courses_by_timeline_classification", { classification: "inprogress", requiredfields: ["id","shortname"] }],
    ["moodle.core_calendar_get_action_events_by_timesort", { limitnum: 5 }],
    ["moodle.core_course_get_contents", { courseid: 1 }],
    ["moodle.message_popup_get_unread_popup_notification_count", { useridto: 123 }],
  ];
  for (const [id, args] of scenarios) {
    try {
      const desc = await call("mu_describe", { id });
      assert.ok(!desc.isError, desc.content[0].text.slice(0, 100));
      const response = await invoke(id, args);
      assert.ok(!response.isError, response.content[0].text.slice(0, 150));
      const out = response.structuredContent;
      assert.ok(ajv.validate(desc.structuredContent.structuredOutput, out), ajv.errorsText());
      results[id] = out;
      console.log("PASS", id);
    } catch (error) {
      failed.push(id);
      console.error("FAIL", id, error.message.slice(0, 320));
    }
  }
  assert.deepEqual(failed, []);
  assert.equal(results["eregistration.registration"].transactions[0].amount, null);
  assert.equal(results["eregistration.registration"].courses[0].code, "ITCS214");
  assert.equal(results["myprofile.exams"].emptyReason.code, "status_badge");
  assert.match(results["myprofile.exams"].emptyReason.text, /e-Registration/);
  assert.equal(results["mycourses.course_outline"].courses[0].comparison.state, "review");
  assert.equal(results["mycourses.assignments"].timelineComplete, false);
  assert.equal(results["mycourses.file_text"].text, "Fixture text");
  const url = "https://mycourses.ict.mahidol.ac.th/pluginfile.php/example.docx";
  assert.equal((await invoke("mycourses.file_text", { url })).structuredContent.extracted, false);
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["--version"]).status === 0) {
    const document = await invoke("mycourses.file_text", { url, documents: true });
    assert.equal(document.structuredContent.text, "Example document");
  }
  assert.equal(results["mycourses.attendance"].courses[0].recorded, 1);
  assert.equal(results["portal.timetable"].classes[0].room, "Example");
  assert.equal(results["public.faculty_calendar"].indexAvailable, true);
  assert.equal(results["moodle.message_popup_get_unread_popup_notification_count"].result, 0);
  assert.deepEqual(results["moodle.core_course_get_contents"].result, []);
  assert.equal((await invoke("mycourses.assignments", { semester: "692" })).structuredContent.availability, "not_listed");
  for (const [id, args, reason] of [
    ["myprofile.class_sessions", { from: "2027-02-30" }, /valid YYYY-MM-DD/],
    ["moodle.core_calendar_get_action_events_by_timesort", { userid: 123 }, /omit userid/],
    ["moodle.mod_assign_save_submission", {}, /writes are not enabled/],
  ]) {
    const response = await invoke(id, args);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, reason);
  }
  console.log("PASS all", OPERATIONS.length, "curated operations, 4 raw calls and edge cases");
} finally {
  await client.close();
  await rm(dir, { recursive: true, force: true });
}
