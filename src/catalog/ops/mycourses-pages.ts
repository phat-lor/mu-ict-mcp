import { documentText } from "../documents.ts";
import { parseDocument } from "htmlparser2";
import type { Element } from "domhandler";
import { findAll, findOne, getAttributeValue, textContent } from "domutils";
import { z } from "zod";
import type { Page } from "../../auth/sso.ts";
import { courseRows, enrolled as enrolledCourses } from "../mycourses.ts";
import { loadStudyPlan, type StudyPlanOutput } from "./public.ts";
import { newestSemester, parseSemester, semesterInput, semesterLabel } from "../semester.ts";
import { courseCode, unknownCourse } from "../course.ts";
import { clean, hasClass, monthIndex } from "../html.ts";
import type { Context, Operation } from "../types.ts";

// MyCourses operations beyond courses/attendance: the ICT custom pages (clo.php, /ictdev/
// cancel/make-up, plain GETs with the cookie session) and composites over Moodle web-service
// read functions (assignments, announcements, files).

const PLATFORM = "mycourses";

// ---------------------------------------------------------------- shared helpers

type CourseRow = ReturnType<typeof courseRows>["courses"][number];

const tds = (row: Element) => row.children.filter((c): c is Element => c.type === "tag" && c.name === "td");

/** Plain text of an HTML fragment (entities decoded, whitespace collapsed). */
function htmlText(html: string): string {
  return clean(textContent(parseDocument(html, { decodeEntities: true }).children));
}

/** Unix seconds → `YYYY-MM-DDTHH:MM+07:00` (Asia/Bangkok has no DST), or null for 0/absent. */
export function bangkokTime(unix?: number | null): string | null {
  if (!unix) return null;
  return `${new Date((unix + 7 * 3600) * 1000).toISOString().slice(0, 16)}+07:00`;
}

function isoDay(day: string, month: string, year: string): string | null {
  const m = monthIndex(month);
  return m < 0 ? null : `${year}-${String(m + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

async function enrolled(ctx: Context, classification: "inprogress" | "all"): Promise<CourseRow[]> {
  return ctx.cache(`mycourses:courses:${classification}`, async () => courseRows(classification, await enrolledCourses(ctx.moodle, classification)).courses);
}

/** Credit courses of a semester (default: the current one), optionally one course by code or id. */
async function creditCourses(ctx: Context, opts: { course?: string; semester?: string }): Promise<{ semester: string; courses: CourseRow[] }> {
  const inprogress = await enrolled(ctx, "inprogress");
  const current = newestSemester(inprogress.flatMap((c) => (c.semester ? [c.semester.code] : []))) ?? null;
  // The teaching semester is the newest NNN_ prefix of in-progress courses.
  const semester = parseSemester(opts.semester ?? "current", { teaching: current });
  const pool = semester === current ? inprogress : await enrolled(ctx, "all");
  let courses = pool.filter((c) => c.semester?.code === semester);
  if (courses.length && opts.course) courses = [pickCourse(courses, opts.course)];
  return { semester, courses };
}

const availabilityFields = {
  availability: z.enum(["listed", "not_listed"]),
  note: z.string().optional(),
};

function availability(sem: { semester: string; courses: CourseRow[] }) {
  const semester = { code: sem.semester, label: semesterLabel(sem.semester) };
  if (sem.courses.length) return { semester, availability: "listed" as const };
  return {
    semester, availability: "not_listed" as const,
    note: `MyCourses lists no courses for ${semester.label}. Enrollments can appear late or disappear after term. Courses and work are unconfirmed.`,
  };
}

function pickCourse(courses: CourseRow[], want: string): CourseRow {
  const w = courseCode(want);
  const hit = courses.find((c) => String(c.id) === w || c.code === w || c.shortname.toUpperCase() === w);
  if (!hit) throw new Error(`${want} is not one of these courses: ${courses.map((c) => `${c.code ?? c.name} = id ${c.id}`).join(", ")}.`);
  return hit;
}

/** Any course or site space the student is enrolled in (for files and announcements). */
async function anyCourse(ctx: Context, want: string): Promise<CourseRow> {
  const inprogress = await enrolled(ctx, "inprogress");
  try {
    return pickCourse(inprogress, want);
  } catch {
    return pickCourse(await enrolled(ctx, "all"), want);
  }
}

/** GET a MyCourses page with the cookie session; signs in again once if Moodle's own session ended. */
async function getPage(ctx: Context, path: string, init?: { maxBytes?: number; binary?: boolean }): Promise<Page> {
  let page = await ctx.session.request(PLATFORM, path, init);
  if (/^\/login\//.test(new URL(page.url).pathname)) {
    await ctx.session.resignIn(PLATFORM);
    page = await ctx.session.request(PLATFORM, path, init);
    if (/^\/login\//.test(new URL(page.url).pathname)) throw new Error("MyCourses is signed out (redirected to its login page) even after signing in again.");
  }
  return page;
}

/** Throws a readable error unless `page` is the custom page at `path` itself. */
function expectPage(page: Page, path: string, what: string): ReturnType<typeof parseDocument> {
  const at = new URL(page.url).pathname;
  if (/^\/login\//.test(at)) throw new Error("MyCourses is signed out (redirected to its login page).");
  if (at !== path) throw new Error(`MyCourses has no ${what} here (redirected to ${at}).`);
  if (page.status >= 400) throw new Error(`MyCourses answered HTTP ${page.status} for the ${what}.`);
  const doc = parseDocument(page.body, { decodeEntities: true });
  const err = findOne((e) => hasClass(e, "errormessage"), doc.children);
  if (err) throw new Error(`MyCourses error: ${clean(textContent(err))}`);
  return doc;
}

/** Run `fn` over items, at most `n` at a time, keeping order. */
async function mapLimit<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- mycourses.course_outline

const Outline = z.object({
  courseId: z.number().int(),
  code: z.string(),
  title: z.string().nullable(),
  credits: z
    .object({ total: z.number(), lecture: z.number(), lab: z.number(), selfStudy: z.number() })
    .nullable()
    .describe('From "3 (3-0-6)": credits (lecture-lab-self-study hours per week)'),
  prerequisite: z.string().nullable(),
  prerequisiteState: z.enum(["unspecified", "none", "reported"]),
  prerequisiteSource: z.literal("mycourses.course_outline"),
  comparison: z.object({
    source: z.literal("public.study_plan"), curriculum: z.string(), url: z.string(), modified: z.string(),
    prerequisites: z.array(z.string()),
    state: z.enum(["consistent_codes", "review", "no_plan_match", "unspecified"]),
  }).optional(),
  type: z.string().nullable(),
  year: z.string().nullable().describe("Curriculum year of study"),
  semester: z.string().nullable().describe("Curriculum semester (1, 2 or 3)"),
  description: z.string().nullable(),
  clos: z.array(z.object({ id: z.string().describe("CLO1, CLO2, …"), text: z.string() })),
  instructors: z.array(z.object({ name: z.string().describe("With academic title"), email: z.string().nullable() })),
  schedule: z.array(
    z.object({
      section: z.string().describe('"1", "2", … (or the group name)'),
      day: z.string().nullable().describe("MON … SUN"),
      start: z.string().nullable().describe("HH:MM, 24 h"),
      end: z.string().nullable(),
      room: z.string().nullable(),
      text: z.string(),
    }),
  ),
  updatedOn: z.string().nullable().describe("YYYY-MM-DD"),
  validUntil: z.string().nullable().describe("YYYY-MM-DD"),
});
export type Outline = z.infer<typeof Outline>;
const OutlineOutput = z.object({
  ...availabilityFields,
  comparisonNote: z.string().optional(),
  semester: z.object({ code: z.string(), label: z.string() }),
  courses: z.array(Outline),
  errors: z.array(z.object({ code: z.string(), error: z.string() })),
});
type OutlineOutput = z.infer<typeof OutlineOutput>;

/** `09:00 am` / `01:00 pm` → `09:00` / `13:00`. */
function to24h(t: string): string {
  const m = /^(\d{1,2}):(\d{2})\s*([ap])m$/i.exec(t.trim());
  if (!m) return t.trim();
  const h = (Number(m[1]) % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

/** Parse `/course/clo.php?id=` (rows `td b <label>` → next `td`; the page has no ids). */
export function parseOutlinePage(page: Page, course: { courseId: number; code: string }): Outline {
  const doc = expectPage(page, "/course/clo.php", "course details page (clo.php exists only on credit courses)");
  const table = findOne((e) => e.name === "table" && hasClass(e, "table"), findAll((e) => hasClass(e, "course-content"), doc.children));
  if (!table) throw new Error("The course details page has no details table (its layout may have changed).");
  const rows = new Map<string, Element>();
  for (const tr of findAll((e) => e.name === "tr", table.children)) {
    const cells = tds(tr);
    const label = cells.length === 2 ? findOne((e) => e.name === "b", cells[0].children) : null;
    if (label) rows.set(clean(textContent(label)).toLowerCase(), cells[1]);
  }
  if (!rows.has("course title")) throw new Error('The course details table has no "Course title" row (its layout may have changed).');
  const text = (label: string) => {
    const cell = rows.get(label);
    const t = cell ? clean(textContent(cell)) : "";
    return t && t !== "-" ? t : null;
  };
  const items = (label: string) => {
    const cell = rows.get(label);
    return cell ? findAll((e) => e.name === "li", cell.children) : [];
  };
  /** `<li><b>head</b>rest</li>` → [head without trailing ":", rest]. */
  const split = (li: Element): [string, string] => {
    const b = findOne((e) => e.name === "b", li.children);
    const head = b ? clean(textContent(b)).replace(/\s*:$/, "") : "";
    const rest = clean(li.children.filter((c) => c !== b).map((c) => textContent(c)).join(" "));
    return [head, rest];
  };

  const creditText = text("number of credits");
  const cm = creditText ? /^(\d+)\s*\((\d+)-(\d+)-(\d+)\)/.exec(creditText) : null;
  const day = (label: string) => {
    const m = /^(\d{1,2}) ([A-Za-z]{3,}) (\d{4})$/.exec(text(label) ?? "");
    return m ? isoDay(m[1], m[2], m[3]) : null;
  };

  const instructors = new Map<string, Outline["instructors"][number]>();
  for (const li of items("instructors")) {
    const [name] = split(li);
    const a = findOne((e) => e.name === "a", li.children);
    // The href is a bare email (no mailto:), so read the link text and fall back to the href.
    const email = a ? clean(textContent(a)) || (getAttributeValue(a, "href") ?? "").replace(/^mailto:/, "") || null : null;
    const key = (email ?? name).toLowerCase();
    if (name && !instructors.has(key)) instructors.set(key, { name, email });
  }

  const prerequisite = text("prerequisite");
  return {
    ...course,
    title: text("course title"),
    credits: cm ? { total: Number(cm[1]), lecture: Number(cm[2]), lab: Number(cm[3]), selfStudy: Number(cm[4]) } : null,
    prerequisite,
    prerequisiteSource: "mycourses.course_outline",
    prerequisiteState: !prerequisite ? "unspecified" : /^(none|no prerequisites?|ไม่มี)$/i.test(prerequisite) ? "none" : "reported",
    type: text("type of course"),
    year: text("year"),
    semester: text("semester"),
    description: text("course description"),
    clos: items("courses learning outcome (clos)").map((li) => {
      const [id, rest] = split(li);
      return { id, text: rest };
    }),
    instructors: [...instructors.values()],
    schedule: items("class schedule").map((li) => {
      const [head, rest] = split(li);
      const m = /^([A-Z]{3})\s+(\d{1,2}:\d{2}\s*[ap]m)\s*-\s*(\d{1,2}:\d{2}\s*[ap]m)\s*,\s*(.*)$/i.exec(rest);
      return {
        section: head.replace(/^Section\s+/i, ""),
        day: m ? m[1].toUpperCase() : null,
        start: m ? to24h(m[2]) : null,
        end: m ? to24h(m[3]) : null,
        room: m ? m[4] || null : null,
        text: rest,
      };
    }),
    updatedOn: day("updated on"),
    validUntil: day("valid until"),
  };
}

export function comparePrerequisites(course: Outline, plan: StudyPlanOutput): NonNullable<Outline["comparison"]> {
  const matches = plan.rows.filter(r => r.code === course.code);
  const prerequisites = [...new Set(matches.flatMap(r => r.prerequisites))].sort();
  const codes = [...new Set((course.prerequisite?.match(/[A-Z]{4}[ -]?\d{3}/gi) ?? []).map(courseCode))].sort();
  const state = !matches.length ? "no_plan_match"
    : !prerequisites.length && course.prerequisiteState !== "reported" ? "unspecified"
    : codes.length && codes.join() === prerequisites.join() ? "consistent_codes" : "review";
  return { source: "public.study_plan", curriculum: plan.curriculum, url: plan.url, modified: plan.modified, prerequisites, state };
}

const courseOutline: Operation<{ course?: string; semester: string; comparePlan?: boolean }> = {
  id: "mycourses.course_outline",
  platform: PLATFORM,
  service: PLATFORM,
  title: "Course details: credits, CLOs, instructors, section meeting times",
  summary: "What is this course about: credits, learning outcomes (CLOs), instructors with emails, and when and where each section meets?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      comparePlan: { type: "boolean", default: false, description: "Compare with the 2023 ICT public plan (ID66 onward). Does not establish eligibility." },
      course: { type: "string", description: 'Course code such as "ITCS214", or a MyCourses course id. Omit for every credit course of the semester.' },
      semester: { ...semesterInput({ note: '"current" is the newest NNN_ prefix of in-progress courses. MyCourses usually holds only the current one' }), default: "current" },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(OutlineOutput),
  docs: `Course details from MyCourses' custom ICT page \`/course/clo.php?id=<courseid>\` ("Course Details & CLOs" button on each course page). HTML only, no web-service equivalent; values come from the faculty's curriculum system.

When availability is not_listed the term cannot be checked. Blank or dash prerequisites mean unspecified. Explicit none is distinct. Set comparePlan to compare codes with the public ID66+ plan when enabled. A review flag means the sources need reconciliation. Matching codes alone cannot establish eligibility.

**Returns** per course: \`title\`, \`credits\` parsed from "3 (3-0-6)" (total, lecture, lab and self-study hours a week), \`prerequisite\` (null when "-"), \`type\` (e.g. "Fundamental and Infrastructure"), curriculum \`year\` and \`semester\`, \`description\`, \`clos\` (\`CLO1\` …), \`instructors\` (title + name and email, de-duplicated: the page repeats each instructor once per section), \`schedule\` (one entry per meeting slot: \`section\`, \`day\` MON–SUN, \`start\`/\`end\` in 24 h, \`room\`, and the raw \`text\`), \`updatedOn\` and \`validUntil\` (YYYY-MM-DD). Courses whose page failed are in \`errors\`; the others are still returned.

**Reading it**

- The schedule lists **every section**, not only the student's. The student's own section appears in \`mycourses.class_changes\` rows, on group calendar events (\`groupname\`), or in the portal/e-Registration timetable; attendance dates (\`mycourses.attendance\`) also follow the student's section.
- A section that meets twice a week has two schedule entries with the same \`section\`.
- Course type and CLO wording can differ from the teacher's text on the course page; this page is the curriculum record.
- Site spaces (ICT Announcement 847, Registration News 848, Internship Opportunities 849) have no details page.
- Instructor emails follow \`firstname.three-letters-of-lastname@mahidol.ac.th\`. MyCourses messaging is disabled site-wide, so email is the contact route.

**Related:** \`mycourses.courses\` (course ids), \`mycourses.class_changes\` (cancelled and make-up classes), \`mycourses.attendance\`.

**Example:** \`{"course": "ITCS214"}\`.`,
  examples: [{ course: "ITCS214", semester: "current" }],
  async run(ctx, { course, semester, comparePlan }) {
    const sem = await creditCourses(ctx, { course, semester });
    const out: OutlineOutput = { ...availability(sem), courses: [], errors: [] };
    const results = await mapLimit(sem.courses, 4, async (c) => {
      try {
        return parseOutlinePage(await getPage(ctx, `/course/clo.php?id=${c.id}`), { courseId: c.id, code: c.code! });
      } catch (e) {
        if (course) throw e;
        return { code: c.code!, error: message(e) };
      }
    });
    for (const r of results) {
      if ("error" in r) out.errors.push(r);
      else out.courses.push(r);
    }
    if (comparePlan && out.courses.length) {
      if (ctx.config.advanced?.public === false) out.comparisonNote = "Public faculty access is disabled.";
      else {
        try {
          const plan = await loadStudyPlan("en");
          for (const row of out.courses) row.comparison = comparePrerequisites(row, plan);
        } catch {
          out.comparisonNote = "Public study plan unavailable. Confirm prerequisites with the faculty.";
        }
      }
    }
    return out;
  },
  text: (out: OutlineOutput) =>
    [
      ...(out.note ? [out.note] : []),
      ...(out.comparisonNote ? [out.comparisonNote] : []),
      ...out.courses.map((c) =>
        [
          `${c.code} ${c.title ?? ""}${c.credits ? ` · ${c.credits.total} credits (${c.credits.lecture}-${c.credits.lab}-${c.credits.selfStudy})` : ""}`,
          "  Outline prerequisite: " + (c.prerequisite ?? "unspecified"),
          ...(c.comparison ? [`  ${c.comparison.curriculum}: ${c.comparison.prerequisites.join(", ") || "no codes listed"} [${c.comparison.state}]`] : []),
          ...c.instructors.map((i) => `  Instructor: ${i.name}${i.email ? ` <${i.email}>` : ""}`),
          ...c.schedule.map((s) => `  Section ${s.section}: ${s.text}`),
          ...c.clos.map((l) => `  ${l.id}: ${l.text}`),
        ].join("\n"),
      ),
      ...out.errors.map((e) => `${e.code}: ${e.error}`),
    ].join("\n\n") || "No courses.",
};

// ---------------------------------------------------------------- mycourses.class_changes

const Side = z
  .object({ date: z.string().nullable().describe("YYYY-MM-DD"), start: z.string().nullable(), end: z.string().nullable(), room: z.string().nullable(), text: z.string() })
  .nullable();
const Change = z.object({
  kind: z.enum(["cancel_and_makeup", "cancel_only", "makeup_only", "room_change"]),
  code: z.string().nullable(),
  course: z.string(),
  cohort: z.string().describe('"Year" column, e.g. ICT-2nd'),
  teacher: z.string(),
  section: z.string(),
  cancelled: Side.describe("The original session that is cancelled"),
  makeup: Side.describe("The replacement session (or, for room_change, the session in its new room)"),
});
const ChangesOutput = z.object({
  view: z.literal("upcoming"),
  changes: z.array(Change),
  lastUpdated: z.string().nullable().describe("When the faculty's sync last ran, YYYY-MM-DDTHH:MM local"),
  note: z.string(),
});
type ChangesOutput = z.infer<typeof ChangesOutput>;

const CHANGES_NOTE =
  "This page's default (GET) view lists only upcoming changes. An empty list means no upcoming cancelled or make-up class for the student's own sections, not that none happened.";

/** `Fri. Aug. 07, 2026` → `2026-08-07`. */
function ccmkDate(text: string): string | null {
  const m = /^[A-Za-z]{3}\.?\s+([A-Za-z]{3,4})\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(text);
  return m ? isoDay(m[2], m[1], m[3]) : null;
}

/** `IT332 IT332` → `IT332`: the sync doubles some room strings. */
function dedupeRoom(room: string): string {
  const t = room.split(" ");
  const half = t.length / 2;
  return t.length % 2 === 0 && t.slice(0, half).join(" ") === t.slice(half).join(" ") ? t.slice(0, half).join(" ") : room;
}

function side(cells: Element[]): z.infer<typeof Side> {
  const [date, time, room] = cells.map((c) => clean(textContent(c)));
  if ([date, time, room].every((v) => !v || v === "-")) return null;
  const t = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(time ?? "");
  const r = room && room !== "-" ? dedupeRoom(room) : null;
  return { date: ccmkDate(date ?? ""), start: t ? t[1].padStart(5, "0") : null, end: t ? t[2].padStart(5, "0") : null, room: r, text: [date, time, room].filter((v) => v && v !== "-").join(", ") };
}

/** Parse `/ictdev/cancelmakeupclass.php`: `table#staffTable` rows (the hidden `#studentTable` repeats them). */
export function parseClassChangesPage(page: Page): ChangesOutput {
  const doc = expectPage(page, "/ictdev/cancelmakeupclass.php", "cancel/make-up page");
  const table = findOne((e) => e.name === "table" && e.attribs.id === "staffTable", doc.children);
  if (!table) throw new Error("The cancel/make-up page has no #staffTable (its layout may have changed).");
  const tbody = findOne((e) => e.name === "tbody", table.children);
  const changes: ChangesOutput["changes"] = [];
  for (const tr of tbody ? findAll((e) => e.name === "tr", tbody.children) : []) {
    const cells = tds(tr);
    if (cells.length < 10) {
      const t = clean(textContent(tr));
      if (cells.length === 1 && /^-?\s*No data\s*-?$/i.test(t)) continue;
      throw new Error(`Cancel/make-up row with ${cells.length} cells ("${t.slice(0, 60)}"); expected 10.`);
    }
    // Cancel cells carry .table-danger and make-up cells .table-success; fall back to positions.
    const danger = cells.filter((c) => hasClass(c, "table-danger"));
    const success = cells.filter((c) => hasClass(c, "table-success"));
    const cancelled = side(danger.length === 3 ? danger : cells.slice(4, 7));
    const makeup = side(success.length === 3 ? success : cells.slice(7, 10));
    const badge = findOne((e) => hasClass(e, "badge"), cells[1].children);
    const courseText = clean(cells[1].children.filter((c) => c !== badge).map((c) => textContent(c)).join(" "));
    const roomChange = !!badge && /change\s*room/i.test(textContent(badge));
    const code = /^([A-Z]{2,4}\d{3})_/.exec(courseText);
    changes.push({
      kind: roomChange && !cancelled ? "room_change" : cancelled && makeup ? "cancel_and_makeup" : cancelled ? "cancel_only" : "makeup_only",
      code: code ? code[1] : null,
      course: courseText,
      cohort: clean(textContent(cells[0])),
      teacher: clean(textContent(cells[2])),
      section: clean(textContent(cells[3])),
      cancelled,
      makeup,
    });
  }
  const updated = /Last updated\s*:\s*([A-Za-z]+) (\d{1,2}), (\d{4}) (\d{1,2}:\d{2})/.exec(clean(textContent(doc)));
  const day = updated ? isoDay(updated[2], updated[1], updated[3]) : null;
  return { view: "upcoming", changes, lastUpdated: day ? `${day}T${updated![4].padStart(5, "0")}` : null, note: CHANGES_NOTE };
}

const classChanges: Operation<{ course?: string }> = {
  id: "mycourses.class_changes",
  platform: PLATFORM,
  service: PLATFORM,
  title: "Cancelled and make-up sessions (upcoming)",
  summary: "Is any of my classes cancelled, moved to a make-up session or to another room soon?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      course: { type: "string", description: 'Only this course code, e.g. "ITCS216". Omit for all courses.' },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(ChangesOutput),
  docs: `Upcoming cancelled and make-up classes from MyCourses' custom ICT page \`/ictdev/cancelmakeupclass.php\` ("Cancel / Make-up Class" in the navigation), read with one GET. The table is filtered by the server to **the student's own section** in each course, and it is the only source that **pairs** a cancelled session with the make-up that replaces it.

**Returns** \`changes[]\`, one per table row: \`kind\`, \`code\` (e.g. ITCS216), \`course\`, \`cohort\` ("ICT-2nd"), \`teacher\`, \`section\` ("Section 1", "Group A"), and two sides \`cancelled\` and \`makeup\`, each \`{date YYYY-MM-DD, start, end (HH:MM), room, text}\` or null; \`lastUpdated\` is when the faculty's sync job last ran.

**Kinds**

- \`cancel_and_makeup\`: \`cancelled\` is the original session; \`makeup\` replaces it. The make-up can be **before** the cancelled date.
- \`cancel_only\`: cancelled, no make-up scheduled (yet).
- \`makeup_only\`: an extra or rescheduled session with no paired cancel. A cancel-only and a make-up-only row for the same slot with an empty room usually means "rescheduled in place, room to be announced".
- \`room_change\`: the class meets as usual but in \`makeup.room\`; the original room is not on this page (see the timetable).
- One cancelled session can appear in **two rows** when it is split into two make-ups.

**Limits**

- The GET view shows **upcoming changes only** (the page's default "present" filter). An empty list after the term's classes end is normal. Past changes are on the MyCourses calendar as group events named \`[Cancel]-691_ITCS216\` / \`[Make-up]-…\` (\`moodle.core_calendar_get_calendar_monthly_view\`, \`eventtype: "group"\`) and in the portal timetable (types C/M/R). This operation never sends the page's search form or its sync job.
- Times are local (Asia/Bangkok). Room strings doubled by the sync ("IT332 IT332") are de-duplicated.

**Related:** \`mycourses.course_outline\` (regular section timetable), \`mycourses.attendance\` (make-up meetings appear there too). Missing a make-up because of a clash: the In-Class Absence form ("Make-up Conflict") goes to the instructor within 7 working days of the announcement.

**Example:** \`{}\`, or \`{"course": "ITCS216"}\`.`,
  examples: [{}],
  async run(ctx, { course }) {
    const out = parseClassChangesPage(await getPage(ctx, "/ictdev/cancelmakeupclass.php"));
    if (course) {
      const code = courseCode(course);
      out.changes = out.changes.filter((c) => c.code === code);
      // No row is normal for an enrolled course; for a mistyped code say so.
      if (out.changes.length === 0) {
        const courses = await enrolled(ctx, "inprogress");
        if (!courses.some((c) => c.code === code)) throw unknownCourse(code, "you are enrolled in on MyCourses", courses.map((c) => c.code));
      }
    }
    return out;
  },
  text: (out: ChangesOutput) => {
    const fmt = (s: z.infer<typeof Side>) => (s ? s.text : "-");
    const lines = out.changes.map((c) => `${c.kind}  ${c.code ?? c.course}  ${c.section}  cancelled: ${fmt(c.cancelled)}  make-up: ${fmt(c.makeup)}`);
    return [...(lines.length ? lines : ["No upcoming cancelled or make-up classes."]), "", `Last sync: ${out.lastUpdated ?? "unknown"}`, out.note].join("\n");
  },
};

// ---------------------------------------------------------------- mycourses.assignments

type WsAssignment = {
  id: number;
  cmid: number;
  course: number;
  name: string;
  nosubmissions: number;
  submissiondrafts: number;
  duedate: number;
  allowsubmissionsfromdate: number;
  cutoffdate: number;
  gradingduedate: number;
  teamsubmission: number;
};
type WsEvent = {
  id: number;
  modulename?: string;
  eventtype: string;
  timesort: number;
  overdue?: boolean;
  url?: string;
  groupname?: string | null;
  action?: { actionable: boolean; name: string } | null;
};
type WsStatus = {
  lastattempt?: {
    submission?: { status: string; timemodified: number; plugins?: { type: string; fileareas?: { files?: unknown[] }[] }[] };
    teamsubmission?: { status: string; timemodified: number; plugins?: { type: string; fileareas?: { files?: unknown[] }[] }[] };
    submissionsenabled: boolean;
    locked: boolean;
    graded: boolean;
    canedit: boolean;
    extensionduedate: number | null;
    gradingstatus?: string;
  };
  feedback?: { gradefordisplay?: string; gradeddate?: number };
};

const Standing = z.enum(["submitted", "open", "late_open", "not_open", "closed", "no_online_submission", "unknown"]);
const AssignmentRow = z.object({
  courseId: z.number().int(),
  code: z.string().nullable(),
  cmid: z.number().int().describe("Course-module id: /mod/assign/view.php?id=<cmid>"),
  assignId: z.number().int().describe("Assignment instance id: what mod_assign_* functions call assignid"),
  name: z.string(),
  opens: z.string().nullable(),
  due: z.string().nullable().describe("Effective due time for this student (ISO, +07:00)"),
  dueSource: z.enum(["assignment", "group_override", "extension"]),
  cutoff: z.string().nullable().describe("After this no submission is accepted; null = none"),
  gradingDue: z.string().nullable(),
  status: z.enum(["new", "draft", "submitted", "reopened", "none"]).nullable().describe("Moodle submission status; null if it could not be read"),
  standing: Standing,
  lastModified: z.string().nullable().describe("When the submission was last saved"),
  late: z.boolean().nullable().describe("Submitted after the effective due time"),
  files: z.number().int().nullable(),
  graded: z.boolean(),
  grade: z.string().nullable(),
  url: z.string(),
  error: z.string().optional(),
});
type AssignmentRow = z.infer<typeof AssignmentRow>;
const AssignmentsOutput = z.object({
  ...availabilityFields,
  timelineComplete: z.boolean().nullable().describe("null when no lookup was needed or possible"),
  timelineWarning: z.string().optional(),
  semester: z.object({ code: z.string(), label: z.string() }),
  now: z.string(),
  counts: z.record(z.string(), z.number().int()),
  assignments: z.array(AssignmentRow),
});
type AssignmentsOutput = z.infer<typeof AssignmentsOutput>;

const cmidOf = (url?: string) => {
  const base = "https://example.invalid";
  const id = url && URL.canParse(url, base) ? new URL(url, base).searchParams.get("id") : null;
  return id ? Number(id) : null;
};

/** Merge one assignment with its timeline event and submission status into a row. `now` in unix seconds. */
export function assignmentRow(a: WsAssignment, code: string | null, origin: string, now: number, event?: WsEvent, status?: WsStatus | Error): AssignmentRow {
  const last = status instanceof Error ? undefined : status?.lastattempt;
  const sub = last?.teamsubmission ?? last?.submission;
  const ext = last?.extensionduedate ?? 0;
  // Group overrides show up only as the timeline event's time; the event `instance` is the cmid here.
  const [due, dueSource]: [number, AssignmentRow["dueSource"]] = ext
    ? [ext, "extension"]
    : event && event.eventtype === "due" && event.timesort !== a.duedate
      ? [event.timesort, "group_override"]
      : [a.duedate, "assignment"];
  const statusName = sub ? (["new", "draft", "submitted", "reopened"].includes(sub.status) ? (sub.status as AssignmentRow["status"]) : "none") : last ? "none" : null;
  const files = sub ? sub.plugins?.filter((p) => p.type === "file").flatMap((p) => p.fileareas ?? []).reduce((n, fa) => n + (fa.files?.length ?? 0), 0) ?? 0 : null;
  const canEdit = last ? last.submissionsenabled && last.canedit && !last.locked : event?.action?.actionable;
  let standing: AssignmentRow["standing"];
  if (a.nosubmissions) standing = "no_online_submission";
  else if (statusName === "submitted") standing = "submitted";
  else if (statusName === null && !event) standing = "unknown";
  else if (a.allowsubmissionsfromdate && now < a.allowsubmissionsfromdate) standing = "not_open";
  else if (canEdit === false || (a.cutoffdate && now > a.cutoffdate)) standing = "closed";
  else if (!due || now <= due) standing = "open";
  else standing = "late_open";
  const grade = status instanceof Error ? null : status?.feedback?.gradefordisplay ? htmlText(status.feedback.gradefordisplay) : null;
  return {
    courseId: a.course,
    code,
    cmid: a.cmid,
    assignId: a.id,
    name: a.name,
    opens: bangkokTime(a.allowsubmissionsfromdate),
    due: bangkokTime(due),
    dueSource,
    cutoff: bangkokTime(a.cutoffdate),
    gradingDue: bangkokTime(a.gradingduedate),
    status: statusName,
    standing,
    lastModified: sub && statusName !== "new" ? bangkokTime(sub.timemodified) : null,
    late: statusName === "submitted" && due ? sub!.timemodified > due : statusName === "submitted" ? false : null,
    files,
    graded: !!(last?.graded || grade),
    grade: grade || null,
    url: `${origin}/mod/assign/view.php?id=${a.cmid}`,
    ...(status instanceof Error && { error: `Submission status unavailable: ${status.message}` }),
  };
}

const TODO: AssignmentRow["standing"][] = ["open", "late_open", "not_open", "unknown"];

const assignments: Operation<{ course?: string; semester: string; show: "all" | "todo" }> = {
  id: "mycourses.assignments",
  platform: PLATFORM,
  service: PLATFORM,
  title: "Assignments: due dates and my submission status",
  summary: "What homework is due, what is overdue but still submittable, and what have I submitted or had graded?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      course: { type: "string", description: 'Only this course: code such as "ITCS216" or a MyCourses course id. Omit for every credit course.' },
      semester: { ...semesterInput({ note: '"current" is the newest NNN_ prefix of in-progress courses. MyCourses usually holds only the current one' }), default: "current" },
      show: { type: "string", enum: ["all", "todo"], default: "all", description: '"todo" keeps only assignments not yet submitted that can still be (or will soon be) submitted.' },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(AssignmentsOutput),
  docs: `Every assignment of the semester's credit courses with the student's own state, built from three Moodle read functions: \`mod_assign_get_assignments\` (dates and settings), \`mod_assign_get_submission_status\` per assignment (by **instance id**, not cmid) and the dashboard timeline \`core_calendar_get_action_events_by_timesort\` (group overrides). Sorted by effective due time.

If availability is not_listed, the term is unavailable and an empty result cannot establish that nothing is due. If timelineComplete is false, assignment base dates may be missing overrides. Confirm them in MyCourses.

**Returns** per assignment: \`cmid\` (the id in \`/mod/assign/view.php?id=\`) and \`assignId\` (the instance id \`mod_assign_*\` functions want), \`opens\`, \`due\`, \`cutoff\`, \`gradingDue\` as ISO times in +07:00, \`status\`, \`standing\`, \`lastModified\`, \`late\`, number of submitted \`files\`, \`graded\` and \`grade\` (as Moodle shows it, e.g. "85.00 / 100.00"). \`counts\` tallies the standings.

**Standing**

- \`open\`: not submitted, due time not passed.
- \`late_open\`: due time passed, but no cut-off has passed and Moodle still lets the student submit: a **late submission is still possible** (it is flagged late). This is common here: assignments rarely have a cut-off.
- \`closed\`: not submitted and no longer submittable (cut-off passed, or Moodle locked it).
- \`not_open\`: submissions open later (\`opens\`).
- \`submitted\`: \`late\` says whether it was saved after the due time.
- \`no_online_submission\`: nothing to upload (in-class or paper work); the dates are still the teacher's deadlines.
- \`unknown\`: the submission status could not be read (\`error\` says why).

**Gotchas**

- \`status: "new"\` means a submission record exists but nothing was submitted (opening "Add submission" on the site creates it). \`draft\` is saved but **not submitted** when the assignment uses a "Submit assignment" step; on this site saving usually counts as submitted.
- \`due\` is the student's effective due time: a personal extension (\`dueSource: "extension"\`) or a section override read from the timeline (\`"group_override"\`) wins over the assignment's own date. Overrides are only visible while the assignment is still to do.
- A due time of 00:00 means the very start of that day (the deadline is the night before).
- Feedback and grades are often not released through the assignment; coursework marks may live only in the gradebook (\`moodle.gradereport_user_get_grade_items\`).
- One status call per assignment: for a quick answer about one course, pass \`course\`.

**Related:** \`mycourses.courses\`, \`mycourses.files\` (assignment briefs are attached on the assignment page: \`moodle.mod_assign_get_assignments\` \`introattachments\`), \`moodle.mod_assign_get_submission_status\` for the raw record.

**Example:** \`{"show": "todo"}\` for what is left to do.`,
  examples: [{ semester: "current", show: "todo" }, { course: "ITCS216", semester: "current", show: "all" }],
  async run(ctx, { course, semester, show }) {
    const sem = await creditCourses(ctx, { course, semester });
    const summary = { ...availability(sem), now: bangkokTime(Math.floor(Date.now() / 1000))! };
    const empty = { ...summary, counts: {}, assignments: [], timelineComplete: null } satisfies AssignmentsOutput;
    if (!sem.courses.length) return empty;
    const codes = new Map(sem.courses.map((c) => [c.id, c.code]));
    const origin = ctx.session.service(PLATFORM).origin;
    const now = Math.floor(Date.now() / 1000);
    const res = await ctx.moodle.call<{ courses: { id: number; assignments: WsAssignment[] }[] }>("mod_assign_get_assignments", {
      courseids: sem.courses.map((c) => c.id),
    });
    const list = res.courses.filter((c) => codes.has(c.id)).flatMap((c) => c.assignments);

    if (!list.length) return empty;
    // Timeline from the semester start, paged (limitnum is capped at 50 by Moodle).
    const events = new Map<number, WsEvent>();
    const from = Math.min(...sem.courses.map((c) => (c.start ? Date.parse(`${c.start}T00:00:00+07:00`) / 1000 : now - 120 * 86400)));
    let after = 0;
    const cursors = new Set<number>();
    let timelineComplete = false;
    let warning = "Timeline page limit reached.";
    for (let page = 0; page < 6; page++) {
      const t = await ctx.moodle.call<{ events: WsEvent[]; lastid: number }>("core_calendar_get_action_events_by_timesort", {
        timesortfrom: from,
        limitnum: 50,
        limittononsuspendedevents: true,
        ...(after && { aftereventid: after }),
      });
      for (const e of t.events) {
        const cmid = cmidOf(e.url);
        if (e.modulename === "assign" && e.eventtype === "due" && cmid && !events.has(cmid)) events.set(cmid, e);
      }
      if (t.events.length < 50) {
        timelineComplete = true;
        break;
      }
      if (!Number.isSafeInteger(t.lastid) || t.lastid <= 0 || cursors.has(t.lastid)) {
        warning = "Timeline cursor missing or repeated.";
        break;
      }
      cursors.add(t.lastid);
      after = t.lastid;
    }

    const statuses = await mapLimit(list, 6, (a) =>
      ctx.moodle.call<WsStatus>("mod_assign_get_submission_status", { assignid: a.id }).catch((e: unknown) => new Error(message(e))),
    );
    let rows = list.map((a, i) => assignmentRow(a, codes.get(a.course) ?? null, origin, now, events.get(a.cmid), statuses[i]));
    if (show === "todo") rows = rows.filter((r) => TODO.includes(r.standing));
    rows.sort((x, y) => (x.due ?? "9999").localeCompare(y.due ?? "9999") || x.name.localeCompare(y.name));
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.standing] = (counts[r.standing] ?? 0) + 1;
    return {
      ...summary, counts, assignments: rows, timelineComplete,
      ...(!timelineComplete && { timelineWarning: warning + " Base dates may lack group overrides. Confirm deadlines in MyCourses." }),
    } satisfies AssignmentsOutput;
  },
  text: (out: AssignmentsOutput) =>
    [
      `Assignments, semester ${out.semester.label} (now ${out.now})`,
      ...(out.note ? [out.note] : []),
      ...(out.timelineWarning ? [out.timelineWarning] : []),
      ...out.assignments.map(
        (a) => `${a.due ?? "no due date"}  ${a.code ?? a.courseId}  ${a.name}  [${a.standing}${a.late ? ", late" : ""}${a.graded ? `, graded${a.grade ? ` ${a.grade}` : ""}` : ""}]${a.error ? `  (${a.error})` : ""}`,
      ),
    ].join("\n"),
};

// ---------------------------------------------------------------- mycourses.announcements

type WsFile = { filename: string; filesize?: number; mimetype?: string | null; fileurl: string };
type WsDiscussion = {
  discussion: number;
  name: string;
  subject: string;
  message: string;
  created: number;
  modified: number;
  timemodified: number;
  userfullname?: string;
  pinned?: boolean;
  numreplies?: number;
  attachments?: WsFile[];
};
type WsForum = { id: number; course: number; type: string; name: string };

const Link = z.object({ text: z.string(), url: z.string() });
const FileRef = z.object({ filename: z.string(), size: z.number().nullable(), mimetype: z.string().nullable(), url: z.string() });
const Announcement = z.object({
  discussionId: z.number().int(),
  courseId: z.number().int(),
  course: z.string().describe("Course code, or the site space name"),
  forum: z.string(),
  subject: z.string(),
  author: z.string().nullable(),
  posted: z.string().nullable(),
  modified: z.string().nullable(),
  pinned: z.boolean(),
  replies: z.number().int(),
  text: z.string().describe("Plain text of the post, shortened to `chars`"),
  truncated: z.boolean(),
  links: z.array(Link),
  attachments: z.array(FileRef),
});
type Announcement = z.infer<typeof Announcement>;
const AnnouncementsOutput = z.object({
  announcements: z.array(Announcement),
  posts: z
    .array(z.object({ id: z.number().int(), subject: z.string(), author: z.string().nullable(), posted: z.string().nullable(), text: z.string(), links: z.array(Link), attachments: z.array(FileRef) }))
    .optional()
    .describe("Every post of one discussion, oldest first (only with `discussion`)"),
  errors: z.array(z.object({ course: z.string(), error: z.string() })),
});
type AnnouncementsOutput = z.infer<typeof AnnouncementsOutput>;

/** Links in a post body; mailto and in-page anchors are left out. */
export function postLinks(html: string): z.infer<typeof Link>[] {
  const seen = new Set<string>();
  const out: z.infer<typeof Link>[] = [];
  for (const a of findAll((e) => e.name === "a", parseDocument(html, { decodeEntities: true }).children)) {
    const url = (getAttributeValue(a, "href") ?? "").trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ text: clean(textContent(a)) || url, url: browserUrl(url) });
  }
  return out;
}

const fileRef = (f: WsFile) => ({ filename: f.filename, size: f.filesize ?? null, mimetype: f.mimetype ?? null, url: browserUrl(f.fileurl) });

export function announcementRow(d: WsDiscussion, course: { id: number; label: string }, forum: string, chars: number): Announcement {
  const text = htmlText(d.message);
  return {
    discussionId: d.discussion,
    courseId: course.id,
    course: course.label,
    forum,
    subject: d.subject || d.name,
    author: d.userfullname ?? null,
    posted: bangkokTime(d.created),
    modified: bangkokTime(d.modified || d.timemodified),
    pinned: !!d.pinned,
    replies: d.numreplies ?? 0,
    text: text.length > chars ? `${text.slice(0, chars)}…` : text,
    truncated: text.length > chars,
    links: postLinks(d.message),
    attachments: (d.attachments ?? []).map(fileRef),
  };
}

const announcements: Operation<{ course?: string; limit: number; chars: number; siteSpaces: boolean; discussion?: number }> = {
  id: "mycourses.announcements",
  platform: PLATFORM,
  service: PLATFORM,
  title: "Announcements (course news and ICT-wide news)",
  summary: "What did my teachers or the faculty announce recently on MyCourses (course news, ICT Announcement, Registration News, Internship Opportunities)?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      course: { type: "string", description: 'Only this course or site space: code ("ITCS214"), course id (847 = ICT Announcement), or shortname. Omit for all current courses plus the site spaces.' },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "How many announcements, newest first" },
      chars: { type: "integer", minimum: 100, maximum: 20000, default: 800, description: "Maximum characters of each post's text" },
      siteSpaces: { type: "boolean", default: true, description: "Include the faculty spaces 847, 848 and 849 when `course` is omitted" },
      discussion: { type: "integer", description: "A discussionId from an earlier result: return that discussion's posts in full instead of the list" },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(AnnouncementsOutput),
  docs: `Announcements from the MyCourses forums, newest first, through Moodle read functions: \`mod_forum_get_forums_by_courses\` → \`mod_forum_get_forum_discussions\` per forum (→ \`mod_forum_get_discussion_posts\` with \`discussion\`). Reading this way does **not** mark anything read and logs no view.

**Sources:** each credit course's news forum ("Announcements"), plus the faculty site spaces **847 ICT Announcement** (exams, seat plans, faculty notices), **848 ICT Registration News** and **849 ICT Internship Opportunities** (their forums are "general" type, not "news").

**Returns** \`announcements[]\`: \`discussionId\`, \`course\` (code or space name), \`subject\`, \`author\`, \`posted\` and \`modified\` (ISO +07:00), \`pinned\`, \`replies\`, \`text\` (plain text, cut at \`chars\`; \`truncated\` says so), \`links\` and \`attachments\` (download URLs without any token). Forums that failed are listed in \`errors\` without hiding the others.

**Reading it**

- Sorted by \`posted\`; pinned posts are not moved to the top. A post edited later keeps its \`posted\` time; \`modified\` shows the edit.
- Most "attachments" in faculty posts are **Google Drive / Docs links** in \`links\` (public, anyone with the link); SharePoint links need a Mahidol Microsoft 365 sign-in.
- Moodle attachments in \`attachments\` can be read with \`mycourses.file_text\` (text files) or opened in a browser signed in to MyCourses.
- To read one post in full, call again with \`{"discussion": <discussionId>, "chars": 20000}\`.
- An empty list means the forums have no discussions, not an error. Students cannot post in these forums.

**Related:** \`mycourses.courses\`, \`mycourses.class_changes\` (cancelled classes are not always announced), notifications via \`moodle.message_popup_get_popup_notifications\`.

**Example:** \`{"limit": 5}\`, \`{"course": "847", "limit": 20}\`.`,
  examples: [{ limit: 10, chars: 800, siteSpaces: true }, { course: "847", limit: 20, chars: 800, siteSpaces: true }],
  async run(ctx, { course, limit, chars, siteSpaces, discussion }) {
    if (discussion) {
      const res = await ctx.moodle.call<{ posts: { id: number; subject: string; message: string; timecreated: number; author?: { fullname?: string }; attachments?: WsFile[] }[] }>(
        "mod_forum_get_discussion_posts",
        { discussionid: discussion, sortby: "created", sortdirection: "ASC" },
      );
      return {
        announcements: [],
        posts: res.posts.map((p) => {
          const text = htmlText(p.message);
          return {
            id: p.id,
            subject: p.subject,
            author: p.author?.fullname ?? null,
            posted: bangkokTime(p.timecreated),
            text: text.length > chars ? `${text.slice(0, chars)}…` : text,
            links: postLinks(p.message),
            attachments: (p.attachments ?? []).map(fileRef),
          };
        }),
        errors: [],
      } satisfies AnnouncementsOutput;
    }
    const pool = course
      ? [await anyCourse(ctx, course)]
      : (await enrolled(ctx, "inprogress")).filter((c) => !c.siteSpace || siteSpaces);
    const label = new Map(pool.map((c) => [c.id, c.code ?? c.name]));
    const forums = (await ctx.moodle.call<WsForum[]>("mod_forum_get_forums_by_courses", { courseids: pool.map((c) => c.id) })).filter(
      (f) => label.has(f.course) && (f.type === "news" || pool.find((c) => c.id === f.course)?.siteSpace),
    );
    const out: AnnouncementsOutput = { announcements: [], errors: [] };
    const lists = await mapLimit(forums, 4, async (f) => {
      try {
        const res = await ctx.moodle.call<{ discussions: WsDiscussion[] }>("mod_forum_get_forum_discussions", { forumid: f.id });
        return res.discussions.map((d) => announcementRow(d, { id: f.course, label: label.get(f.course)! }, f.name, chars));
      } catch (e) {
        out.errors.push({ course: label.get(f.course)!, error: message(e) });
        return [];
      }
    });
    out.announcements = lists
      .flat()
      .sort((a, b) => (b.posted ?? "").localeCompare(a.posted ?? "") || b.discussionId - a.discussionId)
      .slice(0, limit);
    return out;
  },
  text: (out: AnnouncementsOutput) =>
    out.posts
      ? out.posts.map((p) => `${p.posted ?? ""}  ${p.subject}${p.author ? ` (${p.author})` : ""}\n${p.text}`).join("\n\n")
      : [
          ...out.announcements.map((a) => `${a.posted ?? ""}  [${a.course}] ${a.subject}${a.pinned ? " (pinned)" : ""}  #${a.discussionId}\n${a.text}`),
          ...out.errors.map((e) => `${e.course}: ${e.error}`),
        ].join("\n\n") || "No announcements.",
};

// ---------------------------------------------------------------- mycourses.files / file_text

/** A Moodle file URL as the student's signed-in browser opens it: `/pluginfile.php/…`, never with a token. */
export function browserUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  u.searchParams.delete("token");
  if (u.pathname.startsWith("/webservice/pluginfile.php/")) u.pathname = u.pathname.slice("/webservice".length);
  return u.href;
}

type WsContent = { type: string; filename: string; filepath?: string | null; filesize?: number; mimetype?: string | null; fileurl: string; timemodified?: number };
type WsModule = { id: number; name: string; modname: string; description?: string; contents?: WsContent[] };
type WsSection = { id: number; section: number; name: string; summary?: string; modules: WsModule[] };

const CourseFile = z.object({
  name: z.string().describe("File name, with the folder path for files inside folders"),
  size: z.number().int().nullable().describe("Bytes; null for files linked from section text (size unknown)"),
  mimetype: z.string().nullable(),
  modified: z.string().nullable(),
  section: z.string(),
  module: z.object({ cmid: z.number().int(), name: z.string(), type: z.string() }).nullable().describe("null for files linked in a section's summary"),
  source: z.enum(["module", "section_summary", "description"]),
  url: z.string().describe("Download URL (needs the MyCourses session; no token). Pass it to mycourses.file_text"),
});
type CourseFile = z.infer<typeof CourseFile>;
const FilesOutput = z.object({
  courseId: z.number().int(),
  course: z.string(),
  files: z.array(CourseFile),
  links: z.array(z.object({ name: z.string(), url: z.string(), section: z.string(), cmid: z.number().int().nullable() })).describe("External links (URL activities and links in section text)"),
});
type FilesOutput = z.infer<typeof FilesOutput>;

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  doc: "application/msword",
  zip: "application/zip",
  txt: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};
const ext = (name: string) => /\.([A-Za-z0-9]+)$/.exec(name)?.[1].toLowerCase() ?? "";

/** Files and links of a core_course_get_contents reply, including files linked in section summaries and descriptions. */
export function courseFiles(sections: WsSection[], origin: string): Pick<FilesOutput, "files" | "links"> {
  const files: CourseFile[] = [];
  const links: FilesOutput["links"] = [];
  const seen = new Set<string>();
  const scan = (html: string | undefined, section: string, module: CourseFile["module"], source: CourseFile["source"]) => {
    if (!html) return;
    for (const a of findAll((e) => e.name === "a", parseDocument(html, { decodeEntities: true }).children)) {
      const href = getAttributeValue(a, "href") ?? "";
      let u: URL;
      try {
        u = new URL(href);
      } catch {
        continue;
      }
      if (u.origin === origin && /^\/(webservice\/)?pluginfile\.php\//.test(u.pathname)) {
        u.search = ""; // ?time= cache-busters, ?token=
        const url = browserUrl(u.href);
        if (seen.has(url)) continue;
        seen.add(url);
        const name = decodeURIComponent(u.pathname.split("/").at(-1) ?? "");
        files.push({ name, size: null, mimetype: MIME[ext(name)] ?? null, modified: null, section, module, source, url });
      } else if (/^https?:$/.test(u.protocol) && !seen.has(u.href)) {
        seen.add(u.href);
        links.push({ name: clean(textContent(a)) || u.href, url: u.href, section, cmid: module?.cmid ?? null });
      }
    }
  };
  for (const s of sections) {
    const section = htmlText(s.name) || `Section ${s.section}`;
    scan(s.summary, section, null, "section_summary");
    for (const m of s.modules) {
      const module = { cmid: m.id, name: htmlText(m.name), type: m.modname };
      for (const c of m.contents ?? []) {
        if (c.type === "url") {
          if (!seen.has(c.fileurl)) links.push({ name: module.name, url: c.fileurl, section, cmid: m.id });
          seen.add(c.fileurl);
          continue;
        }
        if (c.type !== "file" || (m.modname === "page" && c.filename === "index.html")) continue;
        const url = browserUrl(c.fileurl);
        if (seen.has(url)) continue;
        seen.add(url);
        const name = `${(c.filepath ?? "/").replace(/^\//, "")}${c.filename}`;
        // .ipynb comes back as mimetype "sourcecode": trust the extension then.
        const mimetype = c.mimetype && c.mimetype.includes("/") ? c.mimetype : (MIME[ext(name)] ?? c.mimetype ?? null);
        files.push({ name, size: c.filesize ?? null, mimetype, modified: bangkokTime(c.timemodified), section, module, source: "module", url });
      }
      scan(m.description, section, module, "description");
    }
  }
  return { files, links };
}

const files: Operation<{ course: string; match?: string }> = {
  id: "mycourses.files",
  platform: PLATFORM,
  service: PLATFORM,
  title: "Course files, slides and folders",
  summary: "Which lecture slides, documents and other files does a course have on MyCourses, and where do I download them?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      course: { type: "string", description: 'Course code such as "ITCS214", a MyCourses course id, or shortname' },
      match: { type: "string", description: "Only files/links whose name, module or section contains this text (case-insensitive)" },
    },
    required: ["course"],
    additionalProperties: false,
  },
  output: z.toJSONSchema(FilesOutput),
  docs: `Every file of one MyCourses course from \`core_course_get_contents\`: files of File and Folder activities, **plus files linked inside section summaries and activity descriptions**, which no activity list shows (ITCS214 keeps all its lecture slides there). External links (URL activities, links in section text) are listed separately.

**Returns** \`files[]\`: \`name\` (folder files include their sub-path), \`size\` in bytes, \`mimetype\`, \`modified\` (ISO +07:00), \`section\` title, \`module\` (\`cmid\`, name, type: resource, folder, label…; null for section-summary files), \`source\` (\`module\`, \`section_summary\`, \`description\`) and \`url\`; \`links[]\` with \`name\`, \`url\`, \`section\`, \`cmid\`.

**Reading it**

- \`url\` is the normal \`/pluginfile.php/…\` address: it opens in a browser signed in to MyCourses and carries **no token**. Never add one.
- Files linked from section text have no \`size\` or \`modified\`, and their mimetype is guessed from the extension. Their link text ("slide") is often less useful than the file name.
- A File activity's name can differ from its file name; search both (\`match\` does).
- Teachers often share material as Google Drive or SharePoint links instead (\`links\`).
- To read a text file's content, call \`mycourses.file_text\` with its \`url\`.
- Pages (\`mod_page\`) are HTML activities, not files, and are not listed.

**Related:** \`mycourses.courses\` (course ids), \`mycourses.file_text\`, \`mycourses.announcements\` (attachments of posts), \`moodle.core_course_get_contents\` (raw structure).

**Example:** \`{"course": "ITCS214", "match": "lecture"}\`.`,
  examples: [{ course: "ITCS214" }, { course: "ITCS215", match: "unit 2" }],
  async run(ctx, { course, match }) {
    const c = await anyCourse(ctx, course);
    const sections = await ctx.moodle.call<WsSection[]>("core_course_get_contents", { courseid: c.id });
    let { files: list, links } = courseFiles(sections, ctx.session.service(PLATFORM).origin);
    if (match) {
      const m = match.toLowerCase();
      list = list.filter((f) => [f.name, f.section, f.module?.name ?? ""].some((s) => s.toLowerCase().includes(m)));
      links = links.filter((l) => [l.name, l.section].some((s) => s.toLowerCase().includes(m)));
    }
    return { courseId: c.id, course: c.code ?? c.name, files: list, links } satisfies FilesOutput;
  },
  text: (out: FilesOutput) =>
    [
      `${out.course}: ${out.files.length} files, ${out.links.length} links`,
      ...out.files.map((f) => `${f.section} · ${f.name}${f.size !== null ? ` (${Math.round(f.size / 1024)} KB)` : ""}  ${f.url}`),
      ...out.links.map((l) => `${l.section} · link: ${l.name}  ${l.url}`),
    ].join("\n"),
};

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "csv", "tsv", "json", "xml", "html", "htm", "py", "java", "c", "h", "cpp", "hpp", "cs", "js", "ts", "sql", "pde", "ipynb", "r", "m", "sh", "yaml", "yml", "ini", "log",
]);

/**
 * Most bytes of one file file_text downloads. Text is returned only up to maxChars (at most 100,000),
 * and HTML or notebooks shrink when extracted, so 2 MiB is ample; a larger file is cut here instead
 * of being held in memory whole. Notebooks are JSON and can't be parsed from a cut file, so those are refused.
 */
export const FILE_TEXT_MAX_BYTES = 2 * 1024 * 1024;

const FileTextOutput = z.object({
  name: z.string(),
  url: z.string(),
  extracted: z.boolean(),
  text: z.string().nullable(),
  chars: z.number().int().nullable().describe("Length of the full text before truncation (null when the file was too large to download whole)"),
  truncated: z.boolean(),
  note: z.string().optional(),
});
type FileTextOutput = z.infer<typeof FileTextOutput>;

/** The text of a downloaded file: HTML stripped, notebooks reduced to their cells. */
export function extractText(name: string, body: string): string {
  const e = ext(name);
  if (e === "html" || e === "htm") return htmlText(body);
  if (e === "ipynb") {
    try {
      const nb = JSON.parse(body) as { cells?: { cell_type: string; source: string | string[] }[] };
      return (nb.cells ?? []).map((c) => `# [${c.cell_type}]\n${Array.isArray(c.source) ? c.source.join("") : c.source}`).join("\n\n");
    } catch {
      return body;
    }
  }
  return body;
}

const fileText: Operation<{ url: string; maxChars: number; documents?: boolean }> = {
  id: "mycourses.file_text",
  platform: PLATFORM,
  service: PLATFORM,
  title: "Read the text of a MyCourses file",
  summary: "What does this course file say? Download one MyCourses file and return its text (text, code, CSV, HTML, notebooks).",
  kind: "read",
  input: {
    type: "object",
    properties: {
      url: { type: "string", description: "A file `url` from mycourses.files or mycourses.announcements (…/pluginfile.php/…)" },
      documents: { type: "boolean", default: false, description: "Opt in to local PDF, DOCX and PPTX extraction." },
      maxChars: { type: "integer", minimum: 1000, maximum: 100000, default: 20000, description: "Maximum characters of text to return" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  output: z.toJSONSchema(FileTextOutput),
  docs: `Downloads one file from MyCourses (\`/pluginfile.php/…\`, with the student's session) and returns its text.

**Supported:** plain text and source code (\`.txt\`, \`.md\`, \`.csv\`, \`.json\`, \`.py\`, \`.java\`, \`.c\`, \`.pde\`, …), HTML (tags stripped) and Jupyter notebooks (\`.ipynb\`: the cells' source, outputs left out).

**Optional local documents:** Set documents to true for PDF (Poppler pdftotext on PATH) and DOCX/PPTX (Python 3 on PATH). Default false skips binary downloads. Limits are 2 MiB per download, 100 PDF pages or slides, 8 MiB of selected XML, 8 seconds and 1 MiB helper output. Only embedded text is read, in PDF reading order, main Word paragraphs or numeric slide-part order. No OCR, external uploads or macro execution. Inspect the note when extraction is unavailable.

**Returns** \`name\`, \`url\` (no token), \`extracted\`, \`text\` (null when not extracted), \`chars\` (full length) and \`truncated\` (cut at \`maxChars\`).

At most the first 2 MiB of a file is downloaded. A larger text file returns its first part with \`truncated: true\`, \`chars: null\` and a \`note\`; a larger notebook is refused with an error, since it can't be read from a part.

Only URLs on MyCourses' \`pluginfile.php\` are accepted. A \`?token=\` in the URL is removed.

**Related:** \`mycourses.files\` (find the file and its url first), \`mycourses.announcements\`.

**Example:** \`{"url": "https://mycourses.ict.mahidol.ac.th/pluginfile.php/37693/mod_folder/content/2/m5_02_previous_mouse.pde"}\`.`,
  examples: [{ url: "https://mycourses.ict.mahidol.ac.th/pluginfile.php/37693/mod_folder/content/2/m5_02_previous_mouse.pde", maxChars: 20000 }],
  async run(ctx, { url, maxChars, documents }) {
    const origin = ctx.session.service(PLATFORM).origin;
    let u: URL;
    try {
      u = new URL(browserUrl(url), origin);
    } catch {
      throw new Error(`Not a URL: ${url}`);
    }
    if (u.origin !== origin || !u.pathname.startsWith("/pluginfile.php/")) {
      throw new Error("Only MyCourses file URLs (…/pluginfile.php/…, from mycourses.files) can be read.");
    }
    const name = decodeURIComponent(u.pathname.split("/").at(-1) ?? "");
    const e = ext(name);
    const unavailable = (note: string): FileTextOutput => ({
      name, url: u.href, extracted: false, text: null, chars: null, truncated: false,
      note: note + " Open the URL in a browser signed in to MyCourses.",
    });
    const binary = ["pdf", "docx", "pptx"].includes(e);
    if (binary && !documents) return unavailable("Local document extraction is optional. Set documents to true to enable it.");
    if (!binary && !TEXT_EXTENSIONS.has(e)) return unavailable("Unsupported file type.");
    const page = await getPage(ctx, u.pathname + u.search, { maxBytes: FILE_TEXT_MAX_BYTES, binary });
    const at = new URL(page.url).pathname;
    if (page.status >= 400 || !at.includes("pluginfile.php")) {
      throw new Error(page.status >= 400 ? `MyCourses answered HTTP ${page.status} for ${name}.` : `MyCourses did not serve ${name} (redirected to ${at}).`);
    }
    if (binary) {
      if (page.truncated) return unavailable("Document exceeds the 2 MiB limit.");
      if (!page.bytes) return unavailable("The download returned no document bytes.");
      const result = await documentText(e, page.bytes);
      if ("note" in result) return unavailable(result.note);
      const { text } = result;
      return { name, url: u.href, extracted: true, text: text.slice(0, maxChars), chars: text.length, truncated: text.length > maxChars } satisfies FileTextOutput;
    }
    if (page.truncated) {
      const limit = `${FILE_TEXT_MAX_BYTES / 1024 / 1024} MiB`;
      if (e === "ipynb") throw new Error(`${name} is larger than ${limit}, too large to read here (a notebook can't be read from its first part). Open it in a browser signed in to MyCourses.`);
      const text = extractText(name, page.body);
      return {
        name,
        url: u.href,
        extracted: true,
        text: text.slice(0, maxChars),
        chars: null,
        truncated: true,
        note: `The file is larger than ${limit}; only its first ${limit} was downloaded. Open the URL in a browser signed in to MyCourses for the rest.`,
      } satisfies FileTextOutput;
    }
    const text = extractText(name, page.body);
    return { name, url: u.href, extracted: true, text: text.slice(0, maxChars), chars: text.length, truncated: text.length > maxChars } satisfies FileTextOutput;
  },
  text: (out: FileTextOutput) =>
    out.extracted
      ? `${out.name}${out.truncated ? ` (first part${out.chars !== null ? ` of ${out.chars} chars` : `. ${out.note}`})` : ""}\n\n${out.text}`
      : `${out.name}: ${out.note}\n${out.url}`,
};

export const operations: Operation[] = [courseOutline, classChanges, assignments, announcements, files, fileText];
