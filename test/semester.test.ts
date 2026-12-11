import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATIONS } from "../src/catalog/index.ts";
import { validate } from "../src/catalog/registry.ts";
import type { Operation } from "../src/catalog/types.ts";
import {
  bangkokToday,
  nextSemester,
  parseSemester,
  pickListed,
  previousSemester,
  registrationSemester,
  semesterCode,
  semesterFromText,
  semesterInput,
  semesterLabel,
  teachingSemester,
  termWindow,
} from "../src/catalog/semester.ts";

// One semester rule for every service.

test("code(n, Y) and its inverse", () => {
  for (const [n, y, code] of [
    [1, 2026, "691"],
    [2, 2026, "692"],
    [3, 2025, "683"],
    [1, 2024, "671"],
    [1, 2057, "001"], // B.E. 2600 wraps to 00
  ] as const) {
    assert.equal(semesterCode(n, y), code, `${n}/${y}`);
    assert.equal(semesterLabel(code), `${n}/${y}`, code);
  }
  assert.deepEqual(
    ["691", "692", "693", "701", "993"].map(nextSemester),
    ["692", "693", "701", "702", "001"],
  );
  assert.deepEqual(["701", "693", "692", "691", "001"].map(previousSemester), ["693", "692", "691", "683", "993"]);
});

test("century wrap: 993 (3/2056) is before 001 (1/2057)", () => {
  // Summer 3/2056 starts by the month estimate on 1 Jun 2057; 1/2057 on 1 Aug 2057.
  assert.equal(teachingSemester("2057-07-01"), "993");
  assert.equal(teachingSemester("2057-08-15"), "001");
  assert.equal(registrationSemester("2057-07-01"), "001");
  const options = ["001", "993", "992"].map((code) => ({ code, label: semesterLabel(code) }));
  assert.equal(pickListed("current", options, "2057-07-01").code, "993");
  assert.equal(pickListed("next", options, "2057-07-01").code, "001");
  assert.equal(pickListed("current", options, "2057-08-15").code, "001");
});

test("every label format the apps use maps to its code", () => {
  const cases: [string, string | null][] = [
    ["1/2026", "691"],
    ["Semester 1/2026", "691"], // CES labtitle
    ["Available Subjects Semester 2/2026", "692"], // Subject Selection
    ["Final Exam 1/2026", "691"], // portal calendar
    ["3/2567", "673"], // B.E. year
    ["Final Exam 3/2565", "653"],
    ["Final Exam12/2024", "672"], // typo repair: n > 3 → n % 10
    ["Semester starts [1 /2024]", "671"],
    ["ภาคการศึกษาที่ 1/2024", "671"],
    ["เปิดภาคการศึกษา 3/2567", "673"],
    ["2026 1st Semester", "691"], // GradeView
    ["2025 2nd Semester", "682"],
    ["2025 Summer", "683"],
    ["1 of 2026 - ICT - 2nd", "691"], // Moodle category (trailing ordinal is the cohort year)
    ["Semester 2 of 2026", "692"],
    ["691_ITCS216", "691"], // Moodle shortname
    ["[Cancel]-691_ITCS216", "691"], // group event
    ["681_ITCS112", "681"], // archive site
    ["69-1_ICT_Class-Schedule_2nd-Year.pdf", "691"], // www file prefix
    ["no semester", null],
    ["2026-11-30", null], // a date is not a file prefix
    ["7/2026", null], // n still not 1–3 after repair
    ["691", null], // a bare code is ambiguous in free text
  ];
  for (const [text, code] of cases) assert.equal(semesterFromText(text)?.code ?? null, code, text);
  assert.deepEqual(semesterFromText("Semester 1/2026"), { code: "691", label: "1/2026" });
});

test("arguments: current, next, n/YYYY (Gregorian or B.E.) and codes", () => {
  const cases: [string, string][] = [
    ["current", "691"],
    ["next", "692"],
    [" CURRENT ", "691"],
    ["1/2026", "691"],
    [" 1 / 2026 ", "691"],
    ["3/2025", "683"],
    ["1/2569", "691"],
    ["691", "691"],
    [" 692 ", "692"],
  ];
  for (const [spec, code] of cases) assert.equal(parseSemester(spec, { today: "2026-12-10" }), code, spec);
  assert.throws(() => parseSemester("fall"), /Unknown semester "fall"/);
  assert.throws(() => parseSemester("2026"), /Unknown semester "2026"/);
  // A service's own teaching semester overrides the date (MyCourses' newest NNN_ prefix).
  assert.equal(parseSemester("current", { today: "2026-12-10", teaching: "683" }), "683");
  assert.equal(parseSemester("next", { teaching: "693" }), "701");
  assert.equal(parseSemester("next", { today: "2026-12-10", teaching: null }), "692", "no override: by date");
});

test("the two current semesters: teaching and registration target", () => {
  const cases: [string, string, string][] = [
    // date, teaching, registration target
    ["2026-12-10", "691", "692"], // the example the apps themselves show
    ["2026-12-31", "691", "692"], // break after finals: still 1/2026
    ["2027-01-03", "691", "692"],
    ["2027-01-04", "692", "693"], // 2/2026 classes begin
    ["2026-03-02", "682", "683"],
    ["2026-06-03", "682", "683"],
    ["2026-06-04", "683", "691"], // 3/2025 classes begin
    ["2026-07-31", "683", "691"],
    ["2026-08-01", "683", "691"], // 1/2026 classes begin 08-03, not 1 August
    ["2026-08-03", "691", "692"],
    ["2027-05-30", "692", "693"],
    ["2027-05-31", "693", "701"], // 3/2026 classes begin before June
    ["2027-07-01", "693", "701"],
    ["2028-08-01", "711", "712"], // no known date: month estimate
  ];
  for (const [date, teaching, target] of cases) {
    assert.equal(teachingSemester(date), teaching, `teaching ${date}`);
    assert.equal(registrationSemester(date), target, `target ${date}`);
    assert.equal(parseSemester("current", { today: date }), teaching);
    assert.equal(parseSemester("next", { today: date }), target);
  }
  assert.equal(bangkokToday(new Date("2026-07-31T18:00:00Z")), "2026-08-01", "Asia/Bangkok, not UTC");
});

test("term windows run from class begin to the day before the next term", () => {
  assert.deepEqual(termWindow("683"), { from: "2026-06-04", to: "2026-08-02" });
  assert.deepEqual(termWindow("691"), { from: "2026-08-03", to: "2027-01-03" });
  assert.deepEqual(termWindow("692"), { from: "2027-01-04", to: "2027-05-30" });
  assert.deepEqual(termWindow("681"), { from: "2025-08-01", to: "2025-12-31" }, "month estimate");
  assert.deepEqual(termWindow("682"), { from: "2026-01-01", to: "2026-06-03" });
  for (const code of ["681", "682", "683", "691", "692", "693"]) {
    const { from, to } = termWindow(code);
    assert.equal(teachingSemester(from), code);
    assert.equal(teachingSemester(to), code);
  }
});

test("listed semesters (e-Registration, e-Payment): current = newest not after teaching, next = first after", () => {
  const options = ["692", "691", "683", "682", "681"].map((code) => ({ code, label: semesterLabel(code) }));
  const today = "2026-12-10";
  assert.deepEqual(pickListed("current", options, today), { code: "691", label: "1/2026" });
  assert.deepEqual(pickListed("next", options, today), { code: "692", label: "2/2026" });
  assert.equal(pickListed("3/2025", options, today).code, "683");
  assert.equal(pickListed("3/2568", options, today).code, "683");
  assert.equal(pickListed("681", options, today).label, "1/2025");
  assert.throws(() => pickListed("1/2024", options, today), /Listed: 2\/2026 \(692\), 1\/2026 \(691\)/);
  // e-Payment lists no future semester; summer missing → current falls back to the newest before it.
  const epay = options.filter((o) => o.code !== "692" && o.code !== "683");
  assert.throws(() => pickListed("next", epay, today), /No "next" semester .*teaching semester 1\/2026/);
  assert.equal(pickListed("current", epay, "2026-07-01").code, "682");
});

test("one schema fragment: every semester input uses it and accepts exactly what parseSemester does", () => {
  const op = (all: boolean): Operation => ({
    id: all ? "test.semester_all" : "test.semester", platform: "test", service: null, title: "", summary: "", kind: "read", docs: "", run: async () => null,
    input: { type: "object", properties: { semester: semesterInput({ all }) }, additionalProperties: false },
  });
  const check = (semester: string, all = false) => {
    try {
      validate(op(all), { semester });
      return true;
    } catch {
      return false;
    }
  };
  for (const ok of ["current", "next", "Current", "NEXT", "1/2026", " 1 / 2026 ", "3/2567", "691"]) {
    assert.ok(check(ok), ok);
    parseSemester(ok);
  }
  for (const bad of ["all", "fall", "2026", "4/2026", "6911", "1/26"]) assert.ok(!check(bad), bad);
  assert.ok(check("all", true));
  assert.ok(check("All", true));
  // A rejected value gets the accepted forms in words, not the raw pattern.
  assert.throws(
    () => validate(op(false), { semester: "fall 2026" }),
    (e: Error) => /args.semester: "fall 2026" is not accepted: Use "current"/.test(e.message) && !e.message.includes("pattern"),
  );

  const fragment = semesterInput();
  const found: string[] = [];
  const visit = (schema: unknown, path: string) => {
    if (!schema || typeof schema !== "object") return;
    for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
      if (k === "semester" && v && typeof v === "object" && (v as { type?: unknown }).type === "string") {
        found.push(path);
        const p = (v as { pattern?: string }).pattern;
        assert.ok(p === fragment.pattern || p === semesterInput({ all: true }).pattern, `${path}: ${p}`);
        assert.ok(String((v as { description?: string }).description).startsWith(fragment.description.split(" or a code")[0]), path);
      }
      visit(v, `${path}.${k}`);
    }
  };
  for (const op of OPERATIONS) visit(op.input, op.id);
  const ids = new Set(found.map((p) => p.split(".properties")[0]));
  for (const id of [
    "portal.timetable",
    "portal.calendar",
    "myprofile.grades",
    "myprofile.class_sessions",
    "myprofile.gpa_what_if",
    "eregistration.registration",
    "epayment.invoices",
    "epayment.invoice_detail",
    "mycourses.course_outline",
    "mycourses.assignments",
  ]) {
    assert.ok([...ids].some((x) => x.startsWith(id)), id);
  }
});
