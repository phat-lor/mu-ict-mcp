import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { comparePrerequisites, operations, parseOutlinePage } from "../src/catalog/ops/mycourses-pages.ts";
import { courseRows } from "../src/catalog/mycourses.ts";
import type { Context } from "../src/catalog/types.ts";

const courses = [{ id: 1, shortname: "691_ITCS214", fullname: "Example" }];
const task = { id: 3, cmid: 9, course: 1, name: "Example", duedate: 2000 };
const due = { modulename: "assign", url: "/mod/assign/view.php?id=9", eventtype: "due", timesort: 2500 };
const assignments = operations.find(o => o.id === "mycourses.assignments")!;
const outline = operations.find(o => o.id === "mycourses.course_outline")!;
const ajv = new Ajv2020({ strict: false });
function fixture(page?: (i: number) => unknown) {
  let pages = 0;
  const ctx = {
    config: { services: {}, advanced: { public: false } },
    session: { service: () => ({ origin: "https://example.test" }), request: async () => outlinePage("-") },
    cache: (_key: string, load: () => unknown) => load(),
    moodle: { async call(name: string) {
      if (name.startsWith("core_course_get_enrolled")) return { courses };
      if (name === "mod_assign_get_assignments") return { courses: [{ id: 1, assignments: page ? [task] : [] }] };
      if (name === "core_calendar_get_action_events_by_timesort" && page) return page(++pages);
      if (name === "mod_assign_get_submission_status") return { lastattempt: { submissionsenabled: true, canedit: true } };
      throw new Error("Unexpected call " + name);
    } },
  } as unknown as Context;
  return { ctx, pages: () => pages };
}

test("unlisted semester, listed empty semester and invalid selectors have distinct outcomes", async () => {
  const { ctx } = fixture();
  for (const op of [assignments, outline]) {
    const out = await op.run(ctx, { semester: "692" }) as { availability: string };
    assert.ok(ajv.validate(op.output!, out), ajv.errorsText());
    assert.equal(out.availability, "not_listed");
    assert.match(op.text!(out), /unconfirmed/);
    await assert.rejects(op.run(ctx, { semester: "691", course: "ITCS999" }), /not one/);
  }
  const out = await assignments.run(ctx, { semester: "691" }) as { availability: string };
  assert.equal(out.availability, "listed");
  ctx.moodle.call = async () => { throw new Error("signed out"); };
  await assert.rejects(assignments.run(ctx, { semester: "692" }), /signed out/);
});

test("bounded lookup exposes a seventh-page override risk and stops on repeated cursors", async () => {
  for (const repeat of [false, true]) {
    const { ctx, pages } = fixture(i => i > 6 ? { events: [due] } : { events: Array(50).fill({}), lastid: repeat ? 1 : i });
    const out = await assignments.run(ctx, { semester: "691" }) as { timelineComplete: boolean };
    assert.ok(ajv.validate(assignments.output!, out), ajv.errorsText());
    assert.equal(pages(), repeat ? 2 : 6);
    assert.equal(out.timelineComplete, false);
    assert.match(assignments.text!(out), /Confirm deadlines/);
  }
});

test("a non-due event cannot shadow an override, even across pages", async () => {
  const { ctx, pages } = fixture(i => i === 1
    ? { events: Array(50).fill({ ...due, eventtype: "gradingdue" }), lastid: 4 }
    : { events: [due] });
  const out = await assignments.run(ctx, { semester: "691" }) as { timelineComplete: boolean; assignments: { dueSource: string }[] };
  assert.equal(pages(), 2);
  assert.equal(out.timelineComplete, true);
  assert.equal(out.assignments[0].dueSource, "group_override");
});

function outlinePage(value: string) {
  return { url: "https://example.test/course/clo.php", status: 200, body: `<div class="course-content"><table class="table">
    <tr><td><b>Course title</b></td><td>Example</td></tr>
    <tr><td><b>Prerequisite</b></td><td>${value}</td></tr></table></div>` };
}

test("outline evidence is preserved and compared separately with the curriculum", async () => {
  const plan = { curriculum: "2023", modified: "2026-01-01", url: "https://example.test", pageId: 1,
    rows: [{ code: "ITCS214", prerequisites: ["ITCS123"], year: 2, semester: 1, name: "Example",
      lectureCredits: 3, labCredits: 0, credits: 3, placeholder: false }] };
  for (const [value, state, expected] of [["", "unspecified", "review"], ["-", "unspecified", "review"],
    ["None", "none", "review"], ["ITCS 123", "reported", "consistent_codes"], ["ITCS222", "reported", "review"]]) {
    const row = parseOutlinePage(outlinePage(value), { courseId: 1, code: "ITCS214" });
    assert.equal(row.prerequisiteState, state);
    assert.equal(comparePrerequisites(row, plan).state, expected);
  }
  const result = await outline.run(fixture().ctx, { semester: "691", comparePlan: true });
  assert.ok(ajv.validate(outline.output!, result), ajv.errorsText());
  assert.match(outline.text!(result), /disabled/);
});

test("MyCourses uses chronological semester order across 993 to 001", () => {
  const rows = courseRows("all", ["993", "001"].map(code => ({ ...courses[0], shortname: code + "_ITCS214" })));
  assert.equal(rows.newestSemester?.code, "001");
});
