import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { discover, facultyCalendar, facultyPlan } from "../src/catalog/ops/faculty-calendar.ts";
import type { Context } from "../src/catalog/types.ts";

const schedule = "/en/wp-content/uploads/2026/12/69-2_ICT_Class-Schedule_V.3_Up22.12.2026.pdf";
const link = (href: string) => `<a href="${href}">Class Schedule for Semester 2 Academic Year 2026</a>`;

test("selects matching ICT releases, deduplicates anchors and excludes other programs and hosts", () => {
  const links = discover([schedule, schedule + "#page=2", schedule.replace("69-2", "69-1"),
    schedule.replace("ICT", "DST"), "https://example.test" + schedule].map(link).join(""), "692");
  assert.equal(links.length, 1);
  assert.equal(links[0].revision, "V.3_Up22.12.2026");
  assert.equal(discover(link(schedule), "691").length, 0);
});

test("new or competing publications suppress old rows without changing unrelated calendar sources", () => {
  const plan = facultyPlan("692", link(schedule) + link(schedule.replace("V.3", "V.4")));
  assert.equal(plan.meetings.length, 0);
  assert.ok(plan.warnings.some(w => w.includes("withheld")));
  assert.equal(plan.dates.find(d => d.event === "Regular payment")?.to, "2027-01-03");
  const later = facultyPlan("692", '<a href="/registration-2026-revised.pdf">Registration</a>');
  assert.ok(!later.dates.some(d => d.event === "Regular payment"));
  assert.ok(later.dates.some(d => d.event === "Finals"));
});

test("a missing course cannot establish non-offering, other terms do not inherit the snapshot", () => {
  const plan = facultyPlan("692", null, "ITCS214");
  assert.equal(plan.indexAvailable, false);
  assert.equal(plan.meetings.length, 0);
  assert.match(plan.warnings.join(" "), /cannot establish/);
  assert.deepEqual(facultyPlan("701", null).dates, []);
  assert.deepEqual(facultyPlan("701", null).meetings, []);
});

test("scheduled meetings retain revision context, separate lecture and lab, and match schema", async () => {
  const op = facultyCalendar(async () => ({ body: link(schedule) }));
  const value = await op.run({} as Context, { semester: "2/2026", course: "itcs-223" });
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  assert.ok(ajv.validate(op.output!, value), ajv.errorsText());
  const plan = value as ReturnType<typeof facultyPlan>;
  assert.deepEqual(plan.meetings.map(m => m.note), ["Lecture", "Lab"]);
  assert.ok(plan.dates.every(d => d.from <= d.to && plan.sources.some(s => s.url === d.source)));
});
