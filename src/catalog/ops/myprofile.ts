import { parseDocument } from "htmlparser2";
import type { AnyNode, Document, Element } from "domhandler";
import { findAll, findOne, textContent } from "domutils";
import { z } from "zod";
import type { Page } from "../../auth/sso.ts";
import { parseSemester, semester, semesterFromText, semesterInput, semesterLabel, teachingSemester } from "../semester.ts";
import { courseCode, unknownCourse } from "../course.ts";
import { byId, clean, hasClass, monthIndex } from "../html.ts";
import type { Context, JsonSchema, Operation } from "../types.ts";

// Student Information (student.ict.mahidol.ac.th/myprofile/): server-rendered WebForms pages,
// read with plain GETs only (never post GradeReportCur, SCalendar or GradeSimulator).

class MyProfileError extends Error {}

const SERVICE = "myprofile";

// ---------- page and DOM helpers ----------

const isTag = (n: AnyNode): n is Element => n.type === "tag";
const kids = (e: Element, name: string) => e.children.filter((c): c is Element => isTag(c) && c.name === name);
const text = (e: Element | null | undefined) => (e ? clean(textContent(e)) : "");
const orNull = (s: string) => (s === "" ? null : s);
/** "" and "-" (ActivityView's zero) → null; otherwise the number, or null if it is not one. */
const num = (s: string) => (s === "" || s === "-" || Number.isNaN(Number(s)) ? null : Number(s));

/** Text of the descendant whose id matches, or "" when there is none. */
const idText = (root: Document | Element, re: RegExp) => text(findOne((e) => re.test(e.attribs.id ?? ""), root.children));

/** Rows of a table, through thead/tbody/tfoot but not into nested tables. */
function tableRows(table: Element): Element[] {
  return table.children.filter(isTag).flatMap((c) => (c.name === "tr" ? [c] : /^(thead|tbody|tfoot)$/.test(c.name) ? kids(c, "tr") : []));
}

/** `18 Feb 2026` → `2026-02-18`; anything else is returned as it is. */
export function dmyIso(s: string): string {
  const m = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/.exec(s);
  const month = m ? monthIndex(m[2]) : -1;
  return m && month >= 0 ? `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}` : s;
}

/**
 * The page as a DOM, or a MyProfileError when it is not the page asked for. Signed out, most
 * pages land on the app's own Default.aspx (password form) and some go to AD FS; the
 * session normally signs in again first, so this catches what is left.
 */
export function checkPage(page: Page, name: string): Document {
  const url = new URL(page.url);
  if (url.host === "idp.mahidol.ac.th" || /\/Default\.aspx$/i.test(url.pathname) || page.body.includes('id="txtPassword"')) {
    throw new MyProfileError("Student Information is signed out (it showed its login page).");
  }
  if (page.status >= 400) throw new MyProfileError(`Student Information answered HTTP ${page.status} for ${name}.`);
  if (!url.pathname.toLowerCase().endsWith(`/myprofile/${name.toLowerCase()}`)) {
    throw new MyProfileError(`Student Information redirected ${name} to ${url.pathname}; the page is not available.`);
  }
  return parseDocument(page.body, { decodeEntities: true });
}

/** A myprofile page, fetched once per mu_call (exams and the GPA what-if reuse GradeView). */
function load(ctx: Context, name: string): Promise<Document> {
  return ctx.cache(`myprofile:${name}`, async () => checkPage(await ctx.session.request(SERVICE, `/myprofile/${name}`), name));
}

function missing(what: string): never {
  throw new MyProfileError(`${what} was not found on the page; its layout may have changed.`);
}

// ---------- semesters ----------

const Semester = z.object({ code: z.string().describe("YYn code, e.g. 691"), label: z.string().describe("n/YYYY, Gregorian academic year") });
type Semester = z.infer<typeof Semester>;
const sem = semester;

/** "current" | "next" | "1/2026" | "691" → YYn code (current = the teaching semester of `today`). */
export const resolveSemester = (spec: string, today?: string): string => parseSemester(spec, { today });

// ---------- myprofile.grades (GradeView.aspx) ----------

const Regrade = z.object({
  marker: z.enum(["*", "**"]),
  kind: z.enum(["retaken_later", "retake_of_earlier"]).describe("* = this attempt was retaken later; ** = this row is the retake of an earlier attempt"),
  otherSemester: z.string().describe("n/YYYY of the other attempt"),
  otherGrade: z.string().describe("Grade of the other attempt"),
});
const Subject = z.object({
  code: z.string(),
  name: z.string(),
  credit: z.number().nullable(),
  regStatus: z.string().describe("Reg. Sts: N normal, A audit, W withdrawn (verbatim)"),
  grade: z.string().nullable().describe("Letter grade; null when blank (not graded yet, or withheld)"),
  midtermPercent: z.number().nullable(),
  regrade: Regrade.nullable(),
  regradeText: z.string().nullable().describe("The Regrade cell verbatim when it is not in the * / ** form"),
});
const Totals = z.object({ gpa: z.number().nullable(), registeredCredits: z.number().nullable(), earnedCredits: z.number().nullable() });
const GradeSemester = Semester.extend({
  title: z.string().describe('GradeView heading, e.g. "2026 1st Semester"'),
  state: z.enum(["graded", "status_badge", "empty"]),
  status: z.string().nullable().describe('Registration status badge shown instead of courses, e.g. "Academic Leave"'),
  subjects: z.array(Subject),
  sem: Totals,
  cum: Totals,
  pGpa: z.object({ gpa: z.number().nullable(), computedCredits: z.number().nullable() }).nullable().describe("P-GPA, cohort 2568+ only"),
  probation: z.string().nullable().describe('e.g. "Pro #1" (academic probation level), null when none'),
});
export const GradesOutput = z.object({
  summary: z.object({
    cgpa: z.number().nullable(),
    registeredCredits: z.number().nullable(),
    earnedCredits: z.number().nullable(),
    computedCredits: z.number().nullable(),
    transferCredits: z.number().nullable(),
    exitExam: z.object({ status: z.string().nullable(), date: z.string().nullable() }),
    program: z.string().nullable(),
    seniorProject: z.string().nullable(),
  }),
  newestSemester: Semester.nullable(),
  semesters: z.array(GradeSemester),
  withheld: z
    .object({ notice: z.string(), assumedSemester: z.string().nullable().describe("Newest semester with course rows; the notice names none") })
    .nullable(),
  filter: z.object({ semester: z.string().nullable(), course: z.string().nullable() }),
});
export type GradesOutput = z.infer<typeof GradesOutput>;
type GradeSemester = z.infer<typeof GradeSemester>;

const R = "body_ViewGrade_Repeater_ViewGradeDetail_Repeater_";

function parseRegrade(raw: string): Pick<z.infer<typeof Subject>, "regrade" | "regradeText"> {
  if (!raw) return { regrade: null, regradeText: null };
  const m = /^(\*{1,2})\s*([123]\/\d{4})\s*\[([^\]]*)\]$/.exec(raw);
  if (!m) return { regrade: null, regradeText: raw };
  const marker = m[1] as "*" | "**";
  return { regrade: { marker, kind: marker === "*" ? "retaken_later" : "retake_of_earlier", otherSemester: m[2], otherGrade: m[3].trim() }, regradeText: null };
}

/** All semesters on GradeView, unfiltered. */
export function parseGradeView(doc: Document): Omit<GradesOutput, "filter"> {
  const head = byId(doc, "tb-student-head1") ?? missing("The GradeView header (#tb-student-head1)");
  const h = (id: string) => text(byId(head, id));
  const header = findOne((e) => e.name === "tr" && hasClass(e, "table-header"), doc.children) ?? missing("The grade table");
  let table: Element | null = header;
  while (table && table.name !== "table") table = table.parent as Element | null;
  if (!table) missing("The grade table");

  const semesters: GradeSemester[] = [];
  for (const row of tableRows(table)) {
    if (row === header) continue;
    const cur = semesters.at(-1);
    if (findOne((e) => e.name === "td" && hasClass(e, "semester"), [row])) {
      const input = findOne((e) => e.name === "input" && /\$SemesterHeader$/.test(e.attribs.name ?? ""), row.children);
      const code = input?.attribs.value ?? missing("A semester code (hidden SemesterHeader)");
      semesters.push({
        ...sem(code),
        title: idText(row, /^body_ViewGrade_Repeater_Semester_formated_\d+$/),
        state: "empty",
        status: null,
        subjects: [],
        sem: { gpa: null, registeredCredits: null, earnedCredits: null },
        cum: { gpa: null, registeredCredits: null, earnedCredits: null },
        pGpa: null,
        probation: null,
      });
      continue;
    }
    if (!cur) continue;
    if (findOne((e) => /_SubjectCode_\d+$/.test(e.attribs.id ?? ""), row.children)) {
      const cells = kids(row, "td");
      if (cells.length !== 8) throw new MyProfileError(`A GradeView course row has ${cells.length} cells; expected 8.`);
      const f = (field: string) => idText(row, new RegExp(`_${field}_\\d+$`));
      cur.subjects.push({
        code: f("SubjectCode"),
        name: f("SubjectName"),
        credit: num(f("Credit")),
        regStatus: f("RegStatus"),
        grade: orNull(text(cells[5])), // the Grade cell has no id
        midtermPercent: num(f("Score")), // the span named Score is Midterm (%)
        ...parseRegrade(f("RegradeDesc")),
      });
      cur.state = "graded";
    } else if (hasClass(row, "table-summary")) {
      const f = (field: string) => num(idText(row, new RegExp(`^${R}\\d+_${field}$`)));
      cur.sem = { gpa: f("SEM_GPA_LB"), registeredCredits: f("SCreditRegis_LB"), earnedCredits: f("SCreditEarn_LB") };
      cur.cum = { gpa: f("CUM_GPA_LB"), registeredCredits: f("CCreditRegis_LB"), earnedCredits: f("CCreditEarn_LB") };
      const div68up = findOne((e) => /_div68up$/.test(e.attribs.id ?? ""), row.children);
      cur.pGpa = div68up ? { gpa: f("PGPA_LB"), computedCredits: f("PCompCr_LB") } : null;
      cur.probation = orNull(idText(row, /_ProbStatus$/));
    } else {
      const badge = findOne((e) => e.name === "span" && hasClass(e, "label"), row.children);
      if (badge && cur.subjects.length === 0) {
        cur.state = "status_badge";
        cur.status = text(badge);
      }
    }
  }
  // A status-badge semester still renders SEM-GPA 0.00: it is not a real GPA.
  for (const s of semesters) if (s.state === "status_badge") s.sem.gpa = null;

  const note = byId(doc, "body_note4std");
  const newest = semesters.at(-1);
  return {
    summary: {
      cgpa: num(h("lblStuCGPA")),
      registeredCredits: num(h("lblStuRegisteredCredit")),
      earnedCredits: num(h("lblStuEarnedCredit")),
      computedCredits: num(h("lblStuComputedCredit")),
      transferCredits: num(h("lblStuTransferCredit")),
      exitExam: { status: orNull(h("lblStuExitExam")), date: orNull(dmyIso(h("lblStuExitDate"))) },
      program: orNull(h("lblProgram1")),
      seniorProject: h("lblSeniorTitle") === "-" ? null : orNull(h("lblSeniorTitle")),
    },
    newestSemester: newest ? sem(newest.code) : null,
    semesters,
    withheld: note
      ? { notice: text(note), assumedSemester: semesters.filter((s) => s.subjects.length > 0).at(-1)?.code ?? null }
      : null,
  };
}

export function filterGrades(all: Omit<GradesOutput, "filter">, args: { semester?: string; course?: string }, today?: string): GradesOutput {
  const code = args.semester && args.semester.trim().toLowerCase() !== "all" ? resolveSemester(args.semester, today) : null;
  const course = args.course ? courseCode(args.course) || null : null;
  if (course && !all.semesters.some((s) => s.subjects.some((x) => x.code === course))) {
    throw unknownCourse(course, "on GradeView", all.semesters.flatMap((s) => s.subjects.map((x) => x.code)));
  }
  const semesters = all.semesters
    .filter((s) => !code || s.code === code)
    .map((s) => (course ? { ...s, subjects: s.subjects.filter((x) => x.code === course) } : s))
    .filter((s) => !course || s.subjects.length > 0);
  return { ...all, semesters, filter: { semester: code, course } };
}

function gradesText(out: GradesOutput): string {
  const s = out.summary;
  const lines = [`C-GPA ${s.cgpa ?? "–"}, earned ${s.earnedCredits ?? "–"} of ${s.registeredCredits ?? "–"} registered credits`];
  for (const t of out.semesters) {
    lines.push("", `${t.label} (${t.code})${t.status ? ` — ${t.status}` : ""}: SEM-GPA ${t.sem.gpa ?? "–"}, CUM-GPA ${t.cum.gpa ?? "–"}${t.probation ? `, ${t.probation}` : ""}`);
    for (const x of t.subjects) {
      lines.push(`  ${x.code} ${x.name} (${x.credit ?? "?"} cr, ${x.regStatus}) ${x.grade ?? "—"}${x.regrade ? ` ${x.regrade.marker} ${x.regrade.otherSemester} [${x.regrade.otherGrade}]` : ""}`);
    }
  }
  if (out.withheld) lines.push("", `Withheld: ${out.withheld.notice}`);
  return lines.join("\n");
}

const grades: Operation<{ semester: string; course?: string }> = {
  id: "myprofile.grades",
  platform: "myprofile",
  service: SERVICE,
  title: "Grades and GPA by semester",
  summary: "What grades did I get, and what is my semester and cumulative GPA (GPAX), credits and probation status?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      semester: { ...semesterInput({ all: true }), default: "all" },
      course: { type: "string", description: 'Only this course code, e.g. "ITCS112" (every attempt)' },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(GradesOutput) as JsonSchema,
  docs: `Official letter grades from Student Information \`GradeView.aspx\` (the university record; MyCourses only has coursework marks).

**Returns** \`summary\` (C-GPA, registered / earned / computed / transfer credits, exit exam status and date, program, senior project), \`semesters\` oldest first, each with \`code\` (YYn, e.g. 691) and \`label\` (n/YYYY), \`subjects\`, \`sem\` and \`cum\` (GPA, registered and earned credits), \`pGpa\` (only for the 2568+ cohort, else null), \`probation\` (e.g. "Pro #1", the academic probation level; null when none), and \`withheld\`.

**Reading it**

- \`state\`: \`graded\` (course rows), \`status_badge\` (no courses; \`status\` holds the registration status verbatim, e.g. "Academic Leave"; \`sem.gpa\` is null because the page's 0.00 is not a GPA, and Reg. Cr. may still be non-zero), \`empty\`. A badge alone cannot establish whether exams are scheduled.
- \`grade\` is null when the cell is blank: not graded yet, or hidden by the course-evaluation gate.
- \`withheld\` is set when the page says "The data can't be shown because you didn't submit course evaluation": the current term's grades stay hidden until the student completes course evaluations (see \`ces.pending\` if available). The notice names no semester; \`assumedSemester\` is the newest semester with course rows, and the notice can be stale. Never report "no grades" without mentioning it.
- \`regStatus\`: N normal, A audit, W withdrawn (grade is then the letter W; the midterm % is still shown). S/U are pass/fail grades and do not count in GPA.
- \`regrade\` follows the page legend "* = Regrade Semester, ** = Old Semester": \`*\` (\`retaken_later\`) marks an attempt that was retaken in \`otherSemester\` with \`otherGrade\`; \`**\` (\`retake_of_earlier\`) marks the retake, pointing at the old attempt. Both attempts stay listed.
- \`midtermPercent\` is the midterm score in percent (the column called Score on the page), not the final mark.
- \`probation\` and \`cum\` are carried forward into a leave semester.

**Related:** \`myprofile.gpa_what_if\` (projected GPA), \`myprofile.curriculum\` (progress against the curriculum), \`myprofile.exams\`.

**Example:** \`{}\` for everything, \`{"semester": "current"}\`, \`{"course": "ITCS112"}\`.`,
  examples: [{ semester: "all" }, { semester: "1/2026" }, { semester: "all", course: "ITCS112" }],
  run: async (ctx, args) => filterGrades(parseGradeView(await load(ctx, "GradeView.aspx")), args),
  text: gradesText,
};

// ---------- myprofile.curriculum (GradeReportCur.aspx) ----------

const Attempt = z.object({ grade: z.string().nullable(), semester: z.string().nullable().describe("n/YYYY"), semesterCode: z.string().nullable() });
const CurCourse = z.object({
  code: z.string(),
  name: z.string(),
  credit: z.number().nullable(),
  status: z.string().describe('"not_registered", "planned" (taken or registered), or the row title verbatim'),
  attempts: z.array(Attempt).describe("One per registration; more than one = repeated course"),
  prerequisite: z.string().nullable().describe("Free text, usually course codes"),
});
const Category = z.object({
  name: z.string(),
  earned: z.number().nullable(),
  required: z.number().nullable(),
  remaining: z.number().nullable().describe("max(0, required - earned)"),
  courses: z.array(CurCourse),
});
export const CurriculumOutput = z.object({
  categories: z.array(Category),
  counts: z.object({ categories: z.number(), courses: z.number(), notRegistered: z.number(), planned: z.number(), repeated: z.number() }),
  filter: z.object({ category: z.string().nullable(), status: z.string() }),
});
export type CurriculumOutput = z.infer<typeof CurriculumOutput>;
type CurCourse = z.infer<typeof CurCourse>;

const COURSE_STATUS: Record<string, string> = { "Not yet registered": "not_registered", "Planned Course": "planned" };

function attempt(grade: string, semester: string): z.infer<typeof Attempt> | null {
  if (!grade && !semester) return null;
  return { grade: orNull(grade), semester: orNull(semester), semesterCode: semesterFromText(semester)?.code ?? null };
}

export function parseCurriculum(doc: Document): z.infer<typeof Category>[] {
  const table = findOne((e) => e.name === "table" && hasClass(e, "tbST64"), doc.children) ?? missing("The curriculum table (table.tbST64)");
  const categories: z.infer<typeof Category>[] = [];
  let last: CurCourse | undefined;
  let extraRows = 0;
  for (const row of tableRows(table)) {
    const cells = kids(row, "td");
    if (hasClass(row, "trCategory")) {
      const total = cells.find((c) => hasClass(c, "tdTotalCreditEarnStudy"));
      let earned: number | null = null;
      let required: number | null = null;
      try {
        const opt = JSON.parse(total?.attribs["data-option"] ?? "") as { creditStudied?: string; creditRequired?: string };
        earned = num(String(opt.creditStudied ?? ""));
        required = num(String(opt.creditRequired ?? ""));
      } catch {
        const m = /^(-|\d+)\/(\d+)$/.exec(text(total));
        if (m) [earned, required] = [m[1] === "-" ? 0 : Number(m[1]), Number(m[2])];
      }
      if (earned === null && required !== null) earned = 0;
      categories.push({ name: text(cells[0]), earned, required, remaining: required === null ? null : Math.max(0, required - (earned ?? 0)), courses: [] });
      extraRows = 0;
    } else if (cells.length === 6 && cells[0].attribs.title !== undefined) {
      const cat = categories.at(-1) ?? missing("A curriculum category row before the first course");
      const title = cells[0].attribs.title.trim();
      last = {
        code: text(cells[0]),
        name: text(cells[1]),
        credit: num(text(cells[2])),
        status: COURSE_STATUS[title] ?? title,
        attempts: [attempt(text(cells[3]), text(cells[4]))].filter((a) => a !== null),
        prerequisite: orNull(text(cells[5])),
      };
      cat.courses.push(last);
      // Every cell carries rowspan="1"; a repeated course has rowspan > 1 and one 2-cell row per extra attempt.
      extraRows = Math.max(0, Number(cells[0].attribs.rowspan ?? 1) - 1);
    } else if (cells.length === 2 && extraRows > 0 && last) {
      const a = attempt(text(cells[0]), text(cells[1]));
      if (a) last.attempts.push(a);
      extraRows--;
    } else if (cells.length > 0) {
      throw new MyProfileError(`Unexpected curriculum row with ${cells.length} cells; the page layout may have changed.`);
    }
  }
  if (categories.length === 0) missing("Curriculum categories");
  return categories;
}

export function filterCurriculum(categories: z.infer<typeof Category>[], args: { category?: string; status: string }): CurriculumOutput {
  const want = args.category?.trim().toLowerCase() || null;
  const keep = (c: CurCourse) =>
    args.status === "all" ||
    (args.status === "taken" ? c.attempts.length > 0 : args.status === "remaining" ? c.attempts.length === 0 : c.status === args.status);
  const all = categories.flatMap((c) => c.courses);
  return {
    categories: categories.filter((c) => !want || c.name.toLowerCase().includes(want)).map((c) => ({ ...c, courses: c.courses.filter(keep) })),
    counts: {
      categories: categories.length,
      courses: all.length,
      notRegistered: all.filter((c) => c.status === "not_registered").length,
      planned: all.filter((c) => c.status === "planned").length,
      repeated: all.filter((c) => c.attempts.length > 1).length,
    },
    filter: { category: want, status: args.status },
  };
}

const curriculum: Operation<{ category?: string; status: string }> = {
  id: "myprofile.curriculum",
  platform: "myprofile",
  service: SERVICE,
  title: "Curriculum progress (credits per category)",
  summary: "How far am I through my curriculum: credits earned vs required per category, and which courses are done or still to take?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      category: { type: "string", description: 'Only categories whose name contains this text, e.g. "Free Elective" or "Software"' },
      status: {
        type: "string",
        enum: ["all", "taken", "remaining", "planned", "not_registered"],
        default: "all",
        description: "Which course rows to keep: taken (has a grade or semester), remaining (no attempt yet), or by row status",
      },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(CurriculumOutput) as JsonSchema,
  docs: `The curriculum checklist from Student Information \`GradeReportCur.aspx\` ("Grade Curriculum Structure").

**Returns** \`categories\` in page order (23 for the ITCS/B curriculum), each with \`earned\` / \`required\` credits (the page shows "-" for 0), \`remaining\`, and its \`courses\`: \`code\`, \`name\`, \`credit\`, \`status\`, \`attempts\` (grade + semester per registration) and \`prerequisite\`. \`counts\` covers the whole page whatever the filter.

**Reading it**

- \`status\`: \`not_registered\` (never registered) or \`planned\` ("Planned Course": taken, or registered this term). A course with more than one \`attempts\` entry was repeated (e.g. after an F or W); the last attempt is the newest.
- The categories are flat: there is no GenEd / Specific / Free grouping in the page. The specialization tracks (Computer Science, Database Systems, Network and Security, Software Engineering, Health IT, Interactive Multimedia, Information Systems Management, Artificial Intelligence) are separate categories of 15 credits each; a student completes one track, not all, so never add up \`required\` across tracks.
- Grades here can include \`CS\` (meaning unconfirmed, likely credit by examination) besides letters, S, U and W.
- Semester-by-semester grades and GPA are in \`myprofile.grades\`; this page has no GPA.

**Related:** \`myprofile.grades\`, \`myprofile.gpa_what_if\`.

**Example:** \`{"status": "remaining", "category": "Free Elective"}\`.`,
  examples: [{ status: "all" }, { status: "remaining", category: "Free Elective" }],
  run: async (ctx, args) => filterCurriculum(parseCurriculum(await load(ctx, "GradeReportCur.aspx")), args),
};

// ---------- myprofile.class_sessions (SCalendar.aspx) ----------

const Session = z.object({
  date: z.string().describe("YYYY-MM-DD"),
  start: z.string().describe("HH:MM, Asia/Bangkok"),
  end: z.string().describe("HH:MM, Asia/Bangkok"),
  course: z.string().nullable(),
  section: z.number().nullable(),
  kind: z.enum(["class", "cancelled", "makeup"]),
  semester: z.string().describe("YYn, estimated from the date"),
  title: z.string().optional().describe("Raw title, only when it could not be parsed"),
});
export const SessionsOutput = z.object({
  semester: Semester.nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  total: z.number(),
  courses: z.array(z.object({ code: z.string().nullable(), section: z.number().nullable(), class: z.number(), cancelled: z.number(), makeup: z.number() })),
  sessions: z.array(Session),
  note: z.string(),
});
export type SessionsOutput = z.infer<typeof SessionsOutput>;
type Session = z.infer<typeof Session>;

/** Undo a JS string literal's escapes (\\n, \", \', \uXXXX, \xXX, …). */
function unescapeJs(s: string): string {
  const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
  return s.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, e: string) =>
    e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : (simple[e] ?? (e === "\n" ? "" : e)),
  );
}

type RawEvent = { title: string; start: string; end: string; className?: string };

/** Every event of SCalendar's `initCalendar('…')` startup call, deduplicated and sorted by start. */
export function parseCalendar(body: string): Session[] {
  const m = /initCalendar\('((?:[^'\\]|\\[\s\S])*)'\)/.exec(body);
  if (!m) missing("The calendar data (initCalendar call)");
  let events: unknown;
  try {
    events = JSON.parse(unescapeJs(m[1]));
  } catch {
    throw new MyProfileError("The calendar data is not valid JSON after unescaping; the page may have changed.");
  }
  if (!Array.isArray(events)) throw new MyProfileError("The calendar data is not a list of events.");
  const seen = new Set<string>();
  const sessions: Session[] = [];
  for (const e of events as RawEvent[]) {
    const key = `${e.start}|${e.end}|${e.title}`;
    if (seen.has(key) || typeof e.start !== "string") continue;
    seen.add(key);
    const t = /^\s*(?:\[([CM])\])?\s*([A-Z]{2,4}\d{3})\s*\(S\.(\d+)\)\s*$/.exec(e.title ?? "");
    const kind = t?.[1] === "C" || e.className === "text-cancel" ? "cancelled" : t?.[1] === "M" ? "makeup" : "class";
    const date = e.start.slice(0, 10);
    sessions.push({
      date,
      start: e.start.slice(11, 16),
      end: String(e.end ?? "").slice(11, 16),
      course: t?.[2] ?? null,
      section: t ? Number(t[3]) : null,
      kind,
      semester: teachingSemester(date),
      ...(!t && { title: clean(String(e.title ?? "")) }),
    });
  }
  return sessions.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start) || (a.course ?? "").localeCompare(b.course ?? ""));
}

const SESSIONS_NOTE =
  "SCalendar lists the section timetable of every course ever registered, including terms later replaced by a leave: it is not proof of current enrolment " +
  "(check myprofile.grades for a status badge). No rooms or instructors here. Semesters come from dates: a session belongs to the latest term whose classes had begun (known class-begin dates, else 1 Aug, 1 Jan, 1 Jun).";

export function filterSessions(
  all: Session[],
  args: { semester?: string; from?: string; to?: string; course?: string },
  today?: string,
): SessionsOutput {
  for (const [name, date] of [["from", args.from], ["to", args.to]] as const) {
    if (date !== undefined && !z.iso.date().safeParse(date).success) throw new Error(name + " must be a valid YYYY-MM-DD date.");
  }
  if (args.from && args.to && args.from > args.to) throw new Error("from must be on or before to.");
  const spec = args.semester ?? (args.from || args.to ? "all" : "current");
  const code = spec.trim().toLowerCase() === "all" ? null : resolveSemester(spec, today);
  const course = args.course ? courseCode(args.course) || null : null;
  if (course && !all.some((s) => s.course === course)) throw unknownCourse(course, "in the class sessions", all.map((s) => s.course));
  const sessions = all.filter(
    (s) => (!code || s.semester === code) && (!args.from || s.date >= args.from) && (!args.to || s.date <= args.to) && (!course || s.course === course),
  );
  const courses = new Map<string, SessionsOutput["courses"][number]>();
  for (const s of sessions) {
    const k = `${s.course}|${s.section}`;
    const c = courses.get(k) ?? { code: s.course, section: s.section, class: 0, cancelled: 0, makeup: 0 };
    c[s.kind === "class" ? "class" : s.kind]++;
    courses.set(k, c);
  }
  return {
    semester: code ? sem(code) : null,
    from: args.from ?? null,
    to: args.to ?? null,
    total: sessions.length,
    courses: [...courses.values()].sort((a, b) => (a.code ?? "").localeCompare(b.code ?? "")),
    sessions,
    note: SESSIONS_NOTE,
  };
}

const MARK = { class: "", cancelled: " [cancelled]", makeup: " [make-up]" };
function sessionsText(out: SessionsOutput): string {
  const head = `${out.total} class sessions${out.semester ? ` in ${out.semester.label}` : ""}${out.from || out.to ? ` (${out.from ?? "…"} to ${out.to ?? "…"})` : ""}`;
  const rows = out.sessions.map((s) => `${s.date} ${s.start}-${s.end} ${s.course ?? s.title} ${s.section ? `S.${s.section}` : ""}${MARK[s.kind]}`.trimEnd());
  return [head, ...rows, "", out.note].join("\n");
}

const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const classSessions: Operation<{ semester?: string; from?: string; to?: string; course?: string }> = {
  id: "myprofile.class_sessions",
  platform: "myprofile",
  service: SERVICE,
  title: "Class sessions calendar (incl. cancelled and make-up)",
  summary: "When did or will my class meetings take place, including cancelled [C] and make-up [M] sessions, for a semester or date range?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      semester: semesterInput({ all: true, note: "Default: \"current\", or \"all\" when from/to is given" }),
      from: { ...DATE, description: "First date to include, YYYY-MM-DD (inclusive)" },
      to: { ...DATE, description: "Last date to include, YYYY-MM-DD (inclusive)" },
      course: { type: "string", description: 'Only this course code, e.g. "ITCS214"' },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(SessionsOutput) as JsonSchema,
  docs: `Every class meeting from the Student Information calendar (\`SCalendar.aspx\`; the events are embedded in the page, from admission to now).

**Defaults:** with no arguments, the current semester (by today's date). Give \`from\`/\`to\` for a date range (then all semesters unless \`semester\` is also given), \`semester: "all"\` for the whole history, \`course\` for one course.

**Returns** \`sessions\` sorted by date and time: \`date\`, \`start\`/\`end\` (HH:MM local time), \`course\`, \`section\`, \`kind\` (\`class\`, \`cancelled\` = "[C]" on the site, \`makeup\` = "[M]"), and \`semester\` (estimated from the date); \`courses\` counts per course and section; \`total\`.

**Reading it**

- **Not proof of enrolment**: the calendar keeps a term's whole timetable even when the student later took leave (GradeView shows "Academic Leave" for that term while the calendar still lists its classes). For "what am I registered in", use e-Registration or check \`myprofile.grades\` for a status badge.
- No rooms, instructors or exams here; the portal's class schedule has rooms and instructors, and room changes.
- Cancelled sessions stay listed with \`kind: "cancelled"\`; count only \`class\` + \`makeup\` as meetings that happen.
- July sessions before the first semester are preparatory courses (codes like ITCS001); they fall in the previous summer by the date rule.
- \`semester\` is the latest term whose classes had begun by that date: the faculty calendar's class-begin date where known (3/2026 begins 2027-05-31), else 1 August, 1 January or 1 June.

**Related:** \`mycourses.attendance\` (was I present), \`myprofile.grades\`, \`myprofile.exams\`.

**Example:** \`{}\`, \`{"from": "2026-11-01", "to": "2026-11-30"}\`, \`{"semester": "2/2025", "course": "ITCS122"}\`.`,
  examples: [{}, { from: "2026-11-01", to: "2026-11-30" }, { semester: "2/2025", course: "ITCS122" }],
  run: async (ctx, args) => {
    const body = await ctx.cache("myprofile:SCalendar.aspx", async () => {
      const page = await ctx.session.request(SERVICE, "/myprofile/SCalendar.aspx");
      checkPage(page, "SCalendar.aspx");
      return page.body;
    });
    return filterSessions(parseCalendar(body), args);
  },
  text: sessionsText,
};

// ---------- myprofile.activities (ActivityView.aspx) ----------

export const ActivitiesOutput = z.object({
  summary: z.array(z.object({ type: z.string(), count: z.number(), hours: z.number() })),
  total: z.object({ count: z.number(), hours: z.number() }),
  required: z.array(z.object({ no: z.number().nullable(), date: z.string(), activity: z.string(), organiser: z.string(), role: z.string(), hours: z.number().nullable() })),
  academic: z.array(z.object({ no: z.number().nullable(), date: z.string(), activity: z.string(), hours: z.number().nullable() })),
  research: z.array(z.object({ no: z.number().nullable(), type: z.string(), research: z.string() })),
});
export type ActivitiesOutput = z.infer<typeof ActivitiesOutput>;

/** Data rows of a GridView: header (th) rows and the "No Activity" badge row are skipped. */
function gridRows(doc: Document, id: string): Element[][] {
  const table = byId(doc, id) ?? missing(`The activity table #${id}`);
  return tableRows(table)
    .map((r) => kids(r, "td"))
    .filter((cells) => cells.length > 0 && !(cells.length === 1 && findOne((e) => e.name === "span" && hasClass(e, "label"), cells[0].children)));
}
const no = (s: string) => num(s.replace(/\.$/, ""));
const zero = (s: string) => num(s) ?? 0;

export function parseActivities(doc: Document): ActivitiesOutput {
  const S = "body_gwActSum_";
  const summary = gridRows(doc, "body_gwActSum").flatMap((cells, i) => {
    const type = text(byId(cells[0], `${S}lbAct_Type_${i}`));
    return type ? [{ type, count: zero(text(byId(cells[1], `${S}lbAct_Count_${i}`))), hours: zero(text(byId(cells[2], `${S}lbAct_Hours_${i}`))) }] : [];
  });
  const Q = "body_gwActTypeRequire_lb";
  return {
    summary,
    total: { count: zero(text(byId(doc, `${S}lbSum_Act`))), hours: zero(text(byId(doc, `${S}lbSum_Hours`))) },
    required: gridRows(doc, "body_gwActTypeRequire").map((cells, i) => {
      const f = (field: string) => text(byId(doc, `${Q}${field}_${i}`));
      return { no: no(f("No")), date: dmyIso(f("Date")), activity: f("Activity"), organiser: f("Organised"), role: f("Role"), hours: num(f("Hour")) };
    }),
    // The cell ids of these two grids were never seen (both empty when mapped): read by column.
    academic: gridRows(doc, "body_gwActTypeAcademic").map((c) => ({ no: no(text(c[0])), date: dmyIso(text(c[1])), activity: text(c[2]), hours: num(text(c[3])) })),
    research: gridRows(doc, "body_gwActTypeResearch").map((c) => ({ no: no(text(c[0])), type: text(c[1]), research: text(c[2]) })),
  };
}

const activities: Operation<Record<string, never>> = {
  id: "myprofile.activities",
  platform: "myprofile",
  service: SERVICE,
  title: "Student activity transcript (hours)",
  summary: "Which student activities have I joined and how many activity hours do I have (required participation, academic competition, research)?",
  kind: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: z.toJSONSchema(ActivitiesOutput) as JsonSchema,
  docs: `The activity transcript from Student Information \`ActivityView.aspx\`.

**Returns** \`summary\` (one row per activity type: Activity Participation, Academic Competition, Research, with \`count\` and \`hours\`), \`total\`, and the three detail lists: \`required\` (required participation: date, activity, organiser, role, hours), \`academic\` (competitions: date, activity, hours) and \`research\` (type, title).

**Reading it**

- The page shows "-" for zero; it is returned as 0. An empty list means the page showed "No Activity".
- Dates are YYYY-MM-DD. Hours are whole numbers.
- The printable "Student Activity Transcript" PDF has the same data and is not an official document (no seal).
- How many hours are required to graduate is not on this page; check the faculty's student handbook or the portal.

**Example:** \`{}\`.`,
  examples: [{}],
  run: async (ctx) => parseActivities(await load(ctx, "ActivityView.aspx")),
};

// ---------- myprofile.exams (ExamSchedule.aspx) ----------

export const ExamsOutput = z.object({
  state: z.enum(["none", "rows", "unrecognized"]),
  rows: z.array(z.object({ group: z.string().nullable(), code: z.string().nullable(), name: z.string().nullable(), cells: z.array(z.string()) })),
  emptyReason: z
    .object({ code: z.enum(["status_badge", "no_rows"]), semester: Semester.nullable(), status: z.string().nullable(), text: z.string() })
    .nullable(),
  pageText: z.string().nullable().describe("Visible text of the schedule area, only when its layout was not recognised"),
  note: z.string(),
});
export type ExamsOutput = z.infer<typeof ExamsOutput>;

const EXAMS_NOTE = "Room and seat show TBA until 17:00 the day before each exam. Exam periods (midterm/final weeks) are on the portal's academic calendar.";

export function parseExamSchedule(doc: Document): Omit<ExamsOutput, "emptyReason"> {
  if (byId(doc, "body_noData")) return { state: "none", rows: [], pageText: null, note: EXAMS_NOTE };
  // Row markup has never been observed: read the layout the page's own CSS defines.
  const rows = findAll((e) => hasClass(e, "row-schedule"), doc.children).map((r) => {
    let panel: Element | null = r;
    while (panel && !hasClass(panel, "panel")) panel = panel.parent as Element | null;
    const heading = panel ? findOne((e) => hasClass(e, "panel-heading") || hasClass(e, "bg-header"), panel.children) : null;
    return {
      group: orNull(text(heading)),
      code: orNull(text(findOne((e) => hasClass(e, "col-subjectCode"), r.children))),
      name: orNull(text(findOne((e) => hasClass(e, "col-subjectName"), r.children))),
      cells: r.children.filter(isTag).map(text).filter(Boolean),
    };
  });
  if (rows.length > 0) return { state: "rows", rows, pageText: null, note: EXAMS_NOTE };
  const h3 = findOne((e) => e.name === "h3" && text(e) === "Exam Schedule", doc.children) ?? missing("The exam schedule");
  const parent = h3.parent as Element;
  const after = parent.children.slice(parent.children.indexOf(h3) + 1).filter(isTag).filter((e) => e.name !== "script" && e.attribs.id !== "modalTBA");
  return { state: "unrecognized", rows: [], pageText: after.map(text).join("\n").slice(0, 4000) || null, note: EXAMS_NOTE };
}

const exams: Operation<Record<string, never>> = {
  id: "myprofile.exams",
  platform: "myprofile",
  service: SERVICE,
  title: "My exam schedule (midterm/final)",
  summary: "When and where are my exams (date, time, room, seat), or why is my exam schedule empty?",
  kind: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: z.toJSONSchema(ExamsOutput) as JsonSchema,
  docs: `The student's personal exam timetable from Student Information \`ExamSchedule.aspx\`, the only student-facing source (the exam management system is staff-only).

**Returns** \`state\`:

- \`none\`: the page says "There is no exam schedule right now" (decided server-side for this student). \`emptyReason\` explains it: \`status_badge\` when GradeView shows a registration status for the current semester instead of courses (e.g. "Academic Leave", which alone cannot establish registration or exam eligibility), otherwise \`no_rows\` (outside an exam period, not yet published, or no exams for the registered courses). Check the portal academic calendar for exam weeks before saying "no exams".
- \`rows\`: one entry per exam with \`group\` (panel heading, most likely the exam date or Midterm/Final), \`code\`, \`name\` and \`cells\` (every cell's text in page order: expect date, time, room, seat). **This row layout was inferred from the page's CSS and has not been seen with real data**: read \`cells\` and say so if a field is unclear.
- \`unrecognized\`: neither form was found; \`pageText\` holds the visible text of the schedule area.

**Reading it:** room and seat stay "TBA" until 17:00 the day before each exam. Seat and room are per exam; confirm on the site on the day.

**Related:** \`myprofile.grades\` (status badges such as Academic Leave), \`myprofile.class_sessions\`.

**Example:** \`{}\`.`,
  examples: [{}],
  run: async (ctx) => {
    const parsed = parseExamSchedule(await load(ctx, "ExamSchedule.aspx"));
    return { ...parsed, emptyReason: parsed.state === "none" ? await emptyReason(ctx) : null };
  },
};

/** Why ExamSchedule is empty, from the current semester's GradeView state (best effort). */
export function examEmptyReason(gradeView: Omit<GradesOutput, "filter"> | null, today?: string): NonNullable<ExamsOutput["emptyReason"]> {
  const code = resolveSemester("current", today);
  const block = gradeView?.semesters.find((s) => s.code === code);
  if (block?.state === "status_badge") {
    return {
      code: "status_badge",
      semester: sem(code),
      status: block.status,
      text: `GradeView shows ${block.label} as "${block.status}" instead of course rows. No exam rows are currently shown. Check e-Registration separately for enrollment and confirm the exam schedule with the faculty.`,
    };
  }
  return {
    code: "no_rows",
    semester: sem(code),
    status: null,
    text: "No exam rows for this student right now: outside an exam period, not yet published, or no exams for the registered courses. Check the portal academic calendar for exam weeks.",
  };
}

async function emptyReason(ctx: Context): Promise<ExamsOutput["emptyReason"]> {
  try {
    return examEmptyReason(parseGradeView(await load(ctx, "GradeView.aspx")));
  } catch {
    return examEmptyReason(null);
  }
}

// ---------- myprofile.profile (PersonalProfile.aspx) ----------

const Str = z.string().nullable();
const Address = z.object({
  houseNumber: Str, moo: Str, village: Str, soi: Str, street: Str, subDistrict: Str, district: Str, province: Str, zipcode: Str, phone: Str, fax: Str,
});
const Parent = Address.omit({ phone: true }).extend({
  name: Str, status: Str, occupation: Str, position: Str, organization: Str, education: Str, mobile: Str, phone: Str, email: Str,
});
export const ProfileOutput = z.object({
  program: Str,
  advisors: z.array(z.string()),
  baan: Str,
  studentStatus: Str,
  admissionDate: Str.describe("YYYY-MM-DD"),
  muEmail: Str,
  sensitive: z
    .object({
      studentId: Str, nameEn: Str, nameTh: Str, staff: Str, idNumber: Str, birthDate: Str, gender: Str, nationality: Str, race: Str, religion: Str,
      bloodType: Str, school: Str, schoolGpa: Str, phone: Str, otherEmail: Str, permanentAddress: Address, currentAddress: Address,
      family: z.object({ siblingOrder: Str, siblings: Str, father: Parent, mother: Parent, guardian: z.object({ name: Str, relationship: Str }) }),
    })
    .optional()
    .describe("Only with include_sensitive: true"),
});
export type ProfileOutput = z.infer<typeof ProfileOutput>;

const ADDRESS = { houseNumber: "HouseNumber", moo: "Moo", village: "VorB", soi: "Soi", street: "Street", subDistrict: "SubDistrict", district: "District", province: "Province", zipcode: "Zipcode" };
const PARENT = { name: "Name", status: "Status", occupation: "Occupation", position: "Position", organization: "Organization", education: "Education", ...ADDRESS, mobile: "MobileNo", phone: "PhoneNo", fax: "Fax", email: "Email" };

export function parseProfile(doc: Document, includeSensitive: boolean): ProfileOutput {
  byId(doc, "tb-student-head") ?? missing("The profile header (#tb-student-head)");
  const v = (id: string) => orNull(text(byId(doc, id)));
  const b = (field: string) => v(`body_${field}`);
  const group = <K extends string>(prefix: string, fields: Record<K, string>) =>
    Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, b(`${prefix}_${f}`)])) as Record<K, string | null>;
  const out: ProfileOutput = {
    program: v("lblProgram"),
    advisors: (v("lblAdvisor") ?? "").split(",").map(clean).filter(Boolean),
    baan: v("lbBaan"),
    studentStatus: b("StudentStatus"),
    admissionDate: b("AdmissionDate") && dmyIso(b("AdmissionDate")!),
    muEmail: b("MUemail"),
  };
  if (!includeSensitive) return out;
  const address = (p: string) => ({ ...group(p, ADDRESS), phone: b(`${p}_PhoneNo`), fax: b(`${p}_Fax`) });
  out.sensitive = {
    studentId: v("lblStudentID"),
    nameEn: v("lblStuEName"),
    nameTh: v("lblStuTName"),
    staff: v("lblStaffName"),
    idNumber: b("PersonalID"),
    birthDate: b("BirthDate") && dmyIso(b("BirthDate")!),
    gender: b("Gender"),
    nationality: b("Nationality"),
    race: b("Race"),
    religion: b("Religion"),
    bloodType: b("BloodType"),
    school: b("School"),
    schoolGpa: b("SchoolGPA"),
    phone: b("PhoneNo"),
    otherEmail: b("Otheremail"),
    permanentAddress: address("P"),
    currentAddress: address("C"),
    family: {
      siblingOrder: b("OrdinalSib"),
      siblings: b("NumberSib"),
      father: group("F", PARENT),
      mother: group("M", PARENT),
      guardian: { name: b("G_Name"), relationship: b("G_Relationship") },
    },
  };
  return out;
}

const profile: Operation<{ include_sensitive: boolean }> = {
  id: "myprofile.profile",
  platform: "myprofile",
  service: SERVICE,
  title: "Student profile (program, advisors, status)",
  summary: "What is my program, who are my academic advisors, what is my student status, baan and MU email?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      include_sensitive: {
        type: "boolean",
        default: false,
        description: "Also return national ID number, birth date, phone, addresses and family details. Only when the student asks for them.",
      },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(ProfileOutput) as JsonSchema,
  docs: `The student's record header and general information from Student Information \`PersonalProfile.aspx\` (read-only; the app has no edit form).

**By default** returns only: \`program\`, \`advisors\` (academic advisors, a list), \`baan\` (the student's house group), \`studentStatus\` (e.g. "Studying"), \`admissionDate\` (YYYY-MM-DD) and \`muEmail\`.

**\`include_sensitive: true\`** adds \`sensitive\`: student ID, English and Thai names, the responsible staff member, **national ID / passport number, birth date**, gender, nationality, race, religion, blood type, previous school and its GPA, phone numbers, other email, **permanent and current addresses**, and **family details** (parents' names, status, occupation, contacts, addresses; guardian). Request it only when the student explicitly asks for one of these, and do not repeat more of it than the question needs.

**Reading it:** empty fields are null (the page leaves them blank). To change any of this, the student must contact the faculty's student services; nothing here can be edited online.

**Related:** \`myprofile.grades\` (program and C-GPA header), \`myprofile.curriculum\`.

**Example:** \`{}\`, or \`{"include_sensitive": true}\` when the student asks for their address on file.`,
  examples: [{ include_sensitive: false }],
  run: async (ctx, args) => parseProfile(await load(ctx, "PersonalProfile.aspx"), args.include_sensitive),
};

// ---------- myprofile.gpa_what_if (local computation) ----------

/** Grade points (Mahidol 4-point scale). Other grades (S, U, W, I, AU, CS, X, …) carry no points. */
export const GRADE_POINTS: Record<string, number> = { A: 4, "B+": 3.5, B: 3, "C+": 2.5, C: 2, "D+": 1.5, D: 1, F: 0 };
const WHAT_IF_GRADES = [...Object.keys(GRADE_POINTS), "W"];

const Gpa = z.object({ gpa: z.number().nullable(), credits: z.number(), points: z.number() });
export const WhatIfOutput = z.object({
  baseline: Gpa.extend({
    page: z.object({ cgpa: z.number().nullable(), computedCredits: z.number().nullable() }),
    matchesPage: z.boolean().describe("The local method reproduces the page's C-GPA and computed credits"),
  }),
  projected: Gpa.extend({ delta: z.number().nullable() }),
  semesters: z.array(Semester.extend({ before: Gpa, after: Gpa })),
  added: Gpa.nullable().describe("The added courses alone (their semester GPA if they are a whole term)"),
  applied: z.array(z.object({ course: z.string(), semester: z.string().nullable(), credit: z.number(), from: z.string().nullable(), to: z.string() })),
  notes: z.array(z.string()),
});
export type WhatIfOutput = z.infer<typeof WhatIfOutput>;
type WhatIfArgs = { changes: { course: string; grade: string; semester?: string }[]; add: { credit: number; grade: string; course?: string }[] };

type Row = { semester: string; code: string; credit: number; grade: string | null };

function gpaOf(rows: { credit: number; grade: string | null }[]): z.infer<typeof Gpa> {
  let credits = 0;
  let points = 0;
  for (const r of rows) {
    const gp = r.grade === null ? undefined : GRADE_POINTS[r.grade];
    if (gp === undefined) continue;
    credits += r.credit;
    points += gp * r.credit;
  }
  return { gpa: credits ? Math.round((points / credits) * 100) / 100 : null, credits, points };
}

export function gpaWhatIf(grades: Omit<GradesOutput, "filter">, args: WhatIfArgs, today?: string): WhatIfOutput {
  const rows: Row[] = grades.semesters.flatMap((s) => s.subjects.map((x) => ({ semester: s.code, code: x.code, credit: x.credit ?? 0, grade: x.grade })));
  const before = rows.map((r) => ({ ...r }));
  const applied: WhatIfOutput["applied"] = [];
  for (const c of args.changes) {
    const code = courseCode(c.course);
    const semCode = c.semester ? resolveSemester(c.semester, today) : null;
    const target = rows.filter((r) => r.code === code && (!semCode || r.semester === semCode)).at(-1); // newest attempt
    if (!target) {
      throw new MyProfileError(
        `${code}${semCode ? ` in ${semesterLabel(semCode)}` : ""} is not on GradeView; use "add" with its credits for a course not registered yet.`,
      );
    }
    applied.push({ course: code, semester: target.semester, credit: target.credit, from: target.grade, to: c.grade });
    target.grade = c.grade;
  }
  const added = args.add.map((a) => ({ credit: a.credit, grade: a.grade }));
  for (const a of args.add) applied.push({ course: (a.course && courseCode(a.course)) || "(new course)", semester: null, credit: a.credit, from: null, to: a.grade });

  const baseline = gpaOf(before);
  const projected = gpaOf([...rows, ...added]);
  const page = { cgpa: grades.summary.cgpa, computedCredits: grades.summary.computedCredits };
  const matchesPage = page.cgpa !== null && baseline.gpa !== null && Math.abs(page.cgpa - baseline.gpa) < 0.006 && page.computedCredits === baseline.credits;
  const touched = [...new Set(applied.flatMap((a) => a.semester ?? []))];
  const notes = [
    "Assumes every attempt of a repeated course counts (an F stays in the GPA after a retake); W, S, U, I, AU and blank grades carry no points. matchesPage says whether this reproduces the page.",
    "Computed locally from GradeView; the GradeSimulator page is never posted.",
  ];
  if (!matchesPage) {
    notes.push(
      `The local baseline (${baseline.gpa ?? "–"} over ${baseline.credits} credits) differs from the page's C-GPA (${page.cgpa ?? "–"} over ${page.computedCredits ?? "–"} computed credits); read the projection as a change (delta) from the page's value, not as an exact figure.`,
    );
  }
  if (grades.withheld) notes.push(`Some grades are hidden until course evaluation is submitted (${grades.withheld.notice}); hidden grades are not counted unless given in "changes".`);
  return {
    baseline: { ...baseline, page, matchesPage },
    projected: { ...projected, delta: projected.gpa !== null && baseline.gpa !== null ? Math.round((projected.gpa - baseline.gpa) * 100) / 100 : null },
    semesters: touched.map((code) => ({ ...sem(code), before: gpaOf(before.filter((r) => r.semester === code)), after: gpaOf(rows.filter((r) => r.semester === code)) })),
    added: added.length ? gpaOf(added) : null,
    applied,
    notes,
  };
}

const gradeEnum = { type: "string", enum: WHAT_IF_GRADES };
const gpaWhatIfOp: Operation<WhatIfArgs> = {
  id: "myprofile.gpa_what_if",
  platform: "myprofile",
  service: SERVICE,
  title: "GPA what-if calculator",
  summary: "What would my GPA (GPAX) be if I got these grades, or took these new courses?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      changes: {
        type: "array",
        default: [],
        description: "Hypothetical grades for courses already on GradeView (e.g. this term's ungraded courses, or a different grade)",
        items: {
          type: "object",
          properties: {
            course: { type: "string", description: 'Course code, e.g. "ITCS214"' },
            grade: { ...gradeEnum, description: "Hypothetical grade (W removes it from the GPA)" },
            semester: semesterInput({ note: "Which attempt, when the course was taken more than once; default the newest" }),
          },
          required: ["course", "grade"],
          additionalProperties: false,
        },
      },
      add: {
        type: "array",
        default: [],
        description: "Courses not on GradeView yet (e.g. next semester's), with credits and a hypothetical grade",
        items: {
          type: "object",
          properties: {
            credit: { type: "integer", minimum: 1, maximum: 12 },
            grade: gradeEnum,
            course: { type: "string", description: "Optional code, for the report only" },
          },
          required: ["credit", "grade"],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(WhatIfOutput) as JsonSchema,
  docs: `Projects the cumulative GPA (and the GPA of affected semesters) from the student's GradeView grades plus hypothetical grades. Computed locally: reads \`GradeView.aspx\` and never posts the site's Grade Simulator.

**Input:** \`changes\` sets a grade on a course already on GradeView (the newest attempt unless \`semester\` is given); \`add\` adds future courses by credits. Grades: A 4, B+ 3.5, B 3, C+ 2.5, C 2, D+ 1.5, D 1, F 0; W means "not counted".

**Returns** \`baseline\` (GPA computed from the page's grades, with the page's own C-GPA and computed credits, and \`matchesPage\`), \`projected\` (with \`delta\`), \`semesters\` (before/after for each semester touched by \`changes\`), \`added\` (GPA of the added courses alone: next term's semester GPA when they are the whole term), \`applied\` and \`notes\`.

**Reading it**

- If \`matchesPage\` is false (e.g. transfer credits, or grades the page hides), report the projected change (\`delta\`) relative to the page's C-GPA instead of an exact figure.
- The method assumes every attempt of a repeated course counts (retaking an F adds a new grade; the F stays). \`matchesPage\` checks this against the page's C-GPA; if it is false, say the projection is approximate. To model a future retake, use \`add\`.
- Grades withheld by the course-evaluation gate are blank and not counted unless supplied in \`changes\`.
- GPA is rounded to 2 decimals.

**Related:** \`myprofile.grades\` (the grades used here), \`myprofile.curriculum\` (credits still needed).

**Example:** \`{"changes": [{"course": "ITCS214", "grade": "A"}], "add": [{"credit": 3, "grade": "B+"}]}\`.`,
  examples: [{ changes: [{ course: "ITCS112", grade: "A" }], add: [{ credit: 3, grade: "B+" }] }],
  run: async (ctx, args) => gpaWhatIf(parseGradeView(await load(ctx, "GradeView.aspx")), args),
};

export const operations: Operation[] = [grades, curriculum, classSessions, exams, activities, profile, gpaWhatIfOp];
