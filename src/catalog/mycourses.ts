import { parseDocument } from "htmlparser2";
import type { Element } from "domhandler";
import { findAll, findOne, textContent } from "domutils";
import { z } from "zod";
import type { MoodleCaller } from "../moodle/gateway.ts";
import type { Page } from "../auth/sso.ts";
import { courseCode } from "./course.ts";
import { clean, hasClass, monthIndex } from "./html.ts";
import { newestSemester, semesterLabel } from "./semester.ts";
import type { Operation } from "./types.ts";

// MyCourses operations that Moodle's web-service functions do not answer directly: the
// course list with semester codes, and attendance (a custom ICT page with no WS equivalent).

// Attendance lives only on MyCourses' custom /course/attendance.php (no web-service function):
// one table.table-striped row per scheduled meeting of the student's section, No. | Date | Status.

const STATUSES = {
  Attend: "attend",
  "Attend (Late)": "late",
  Leave: "leave",
  Absent: "absent",
  "-": "unrecorded",
} as const;
type Status = (typeof STATUSES)[keyof typeof STATUSES];

const BANNER = /Your attendance (\d+)\/(\d+) \(([\d.]+)%\)/;
/** Credit courses: `691_ITCS214`. Site spaces (847/848/849) have other shortnames and no attendance page. */
const CREDIT_COURSE = /^(\d{3})_([A-Z]{2,4}\d{3})$/;

export const NOT_RECORDED_NOTE =
  '"unrecorded" (shown as "-" on MyCourses) means the teacher has not recorded that meeting yet, not that the student was absent; ' +
  "recording often lags weeks behind. percent = (attend + late + leave) / recorded, as MyCourses computes it.";

export class AttendanceError extends Error {}

const Session = z.object({
  no: z.number().int(),
  date: z.string().describe("YYYY-MM-DD"),
  status: z.enum(["attend", "late", "leave", "absent", "unrecorded"]),
});

const CourseAttendance = z.object({
  courseId: z.number().int(),
  code: z.string(),
  name: z.string(),
  sessions: z.array(Session),
  counts: z.object({
    attend: z.number().int(),
    late: z.number().int(),
    leave: z.number().int(),
    absent: z.number().int(),
    unrecorded: z.number().int(),
  }),
  recorded: z.number().int(),
  percent: z.number().nullable(),
  lastRecordedDate: z.string().nullable(),
  lastSessionDate: z.string().nullable(),
  banner: z.object({ attended: z.number().int(), recorded: z.number().int(), percent: z.number() }).nullable(),
  warning: z.string().optional(),
});
type CourseAttendance = z.infer<typeof CourseAttendance>;

const AttendanceOutput = z.object({
  semester: z.object({ code: z.string(), label: z.string().describe("n/YYYY, academic year") }),
  courses: z.array(CourseAttendance),
  errors: z.array(z.object({ code: z.string(), error: z.string() })),
  note: z.string(),
});
type AttendanceOutput = z.infer<typeof AttendanceOutput>;

type Parsed = { sessions: z.infer<typeof Session>[]; banner: CourseAttendance["banner"] };

/** Parse an attendance.php reply. Throws AttendanceError for anything that is not the attendance table. */
export function parseAttendancePage(page: Page): Parsed {
  const path = new URL(page.url).pathname;
  if (/^\/login\//.test(path)) throw new AttendanceError("MyCourses is signed out (redirected to its login page).");
  if (path !== "/course/attendance.php") {
    throw new AttendanceError(`MyCourses has no attendance page for this course (redirected to ${path}).`);
  }
  if (page.status >= 400) throw new AttendanceError(`MyCourses answered HTTP ${page.status} for the attendance page.`);
  const doc = parseDocument(page.body, { decodeEntities: true });
  const moodleError = findOne((e) => hasClass(e, "errormessage"), doc.children);
  if (moodleError) throw new AttendanceError(`MyCourses error: ${clean(textContent(moodleError))}`);
  const table = findOne((e) => e.name === "table" && hasClass(e, "table-striped"), doc.children);
  if (!table) throw new AttendanceError("The attendance page has no attendance table (its layout may have changed).");

  const sessions: Parsed["sessions"] = [];
  for (const row of findAll((e) => e.name === "tr", table.children)) {
    const cells = row.children.filter((c): c is Element => c.type === "tag" && c.name === "td");
    if (cells.length === 0) continue; // header row
    if (cells.length < 3) throw new AttendanceError(`Attendance row with ${cells.length} cells; expected No. | Date | Status.`);
    const no = Number(clean(textContent(cells[0])));
    const dateText = clean(textContent(cells[1]));
    const statusText = clean(textContent(cells[2]));
    if (!Number.isInteger(no)) throw new AttendanceError(`Attendance row number "${clean(textContent(cells[0]))}" is not a number.`);
    const status = STATUSES[statusText as keyof typeof STATUSES];
    if (!status) throw new AttendanceError(`Row ${no}: unknown attendance status "${statusText}".`);
    sessions.push({ no, date: isoDate(dateText, no), status });
  }

  const m = BANNER.exec(clean(textContent(doc)));
  const banner = m ? { attended: Number(m[1]), recorded: Number(m[2]), percent: Number(m[3]) } : null;
  return { sessions, banner };
}

/** `05-Aug-2026` → `2026-08-05`. */
function isoDate(text: string, no: number): string {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(text);
  const month = m ? monthIndex(m[2]) : -1;
  if (!m || month < 0) throw new AttendanceError(`Row ${no}: unexpected date "${text}" (expected DD-Mon-YYYY).`);
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** Counts and percent from the rows, cross-checked against the page banner when it has one. */
export function summarize(course: { courseId: number; code: string; name: string }, parsed: Parsed): CourseAttendance {
  const counts = { attend: 0, late: 0, leave: 0, absent: 0, unrecorded: 0 } satisfies Record<Status, number>;
  for (const s of parsed.sessions) counts[s.status]++;
  const recorded = parsed.sessions.length - counts.unrecorded;
  const attended = counts.attend + counts.late + counts.leave;
  const percent = recorded ? Math.round((attended / recorded) * 10000) / 100 : null;
  const dates = parsed.sessions.map((s) => s.date).sort();
  const recordedDates = parsed.sessions.filter((s) => s.status !== "unrecorded").map((s) => s.date).sort();
  const { banner } = parsed;
  const result: CourseAttendance = {
    ...course,
    sessions: parsed.sessions,
    counts,
    recorded,
    percent,
    lastRecordedDate: recordedDates.at(-1) ?? null,
    lastSessionDate: dates.at(-1) ?? null,
    banner,
  };
  if (banner && (banner.attended !== attended || banner.recorded !== recorded)) {
    result.warning =
      `MyCourses' banner says ${banner.attended}/${banner.recorded} (${banner.percent}%), ` +
      `but the table rows count ${attended}/${recorded}. The table is shown; the page may be inconsistent.`;
  }
  return result;
}

type EnrolledCourse = {
  id: number;
  shortname: string;
  fullname: string;
  coursecategory?: string;
  startdate?: number;
  enddate?: number;
  progress?: number | null;
};

/** The student's courses in one of Moodle's timeline groupings (uncached; mycourses-pages caches per call). */
export async function enrolled(moodle: MoodleCaller, classification: string): Promise<EnrolledCourse[]> {
  const res = await moodle.call<{ courses: EnrolledCourse[] }>("core_course_get_enrolled_courses_by_timeline_classification", { classification });
  return res.courses;
}

/** Attendance for the current semester's credit courses, or one of them. */
export async function getAttendance(
  deps: { moodle: MoodleCaller; fetchPage: (path: string) => Promise<Page>; resignIn: () => Promise<void> },
  input: { course?: string },
): Promise<AttendanceOutput> {
  const courses = await enrolled(deps.moodle, "inprogress");
  const credit = courses.flatMap((c) => {
    const m = CREDIT_COURSE.exec(c.shortname);
    return m ? [{ courseId: c.id, semester: m[1], code: m[2], name: c.fullname }] : [];
  });
  if (credit.length === 0) throw new AttendanceError("MyCourses lists no in-progress credit courses (shortnames like 691_ITCS214).");
  // The teaching semester is the newest NNN_ prefix among in-progress courses.
  const semester = newestSemester(credit.map((c) => c.semester))!;
  let selected = credit.filter((c) => c.semester === semester);
  if (input.course) {
    const want = courseCode(input.course);
    selected = selected.filter((c) => c.code === want || String(c.courseId) === want);
    if (selected.length === 0) {
      throw new AttendanceError(
        `${input.course} is not one of this semester's credit courses (${credit
          .filter((c) => c.semester === semester)
          .map((c) => `${c.code} = id ${c.courseId}`)
          .join(", ")}). Site spaces such as ICT Announcement have no attendance.`,
      );
    }
  }

  const out: AttendanceOutput = { semester: { code: semester, label: semesterLabel(semester) }, courses: [], errors: [], note: NOT_RECORDED_NOTE };
  for (const c of selected) {
    try {
      out.courses.push(summarize({ courseId: c.courseId, code: c.code, name: c.name }, await fetchAttendance(deps, c.courseId)));
    } catch (e) {
      if (!(e instanceof AttendanceError) || input.course) throw e;
      out.errors.push({ code: c.code, error: e.message });
    }
  }
  return out;
}

async function fetchAttendance(deps: { fetchPage: (path: string) => Promise<Page>; resignIn: () => Promise<void> }, courseId: number) {
  const path = `/course/attendance.php?id=${courseId}`;
  try {
    return parseAttendancePage(await deps.fetchPage(path));
  } catch (e) {
    if (!(e instanceof AttendanceError && /signed out/.test(e.message))) throw e;
    await deps.resignIn(); // Moodle's own session ended while AD FS still knows us
    return parseAttendancePage(await deps.fetchPage(path));
  }
}

/** Short text table for clients that only show text content. */
export function attendanceText(out: AttendanceOutput): string {
  const lines = [`Attendance, semester ${out.semester.label} (${out.semester.code})`, ""];
  const header = ["Course", "Attend", "Late", "Leave", "Absent", "Not rec.", "%", "Last recorded"];
  const rows = out.courses.map((c) => [
    c.code,
    String(c.counts.attend),
    String(c.counts.late),
    String(c.counts.leave),
    String(c.counts.absent),
    String(c.counts.unrecorded),
    c.percent === null ? "–" : c.percent.toFixed(2),
    c.lastRecordedDate ?? "–",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  for (const r of [header, ...rows]) lines.push(r.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd());
  for (const c of out.courses) if (c.warning) lines.push("", `${c.code}: ${c.warning}`);
  for (const e of out.errors) lines.push("", `${e.code}: ${e.error}`);
  lines.push("", out.note);
  return lines.join("\n");
}

/** Shortname `691_ITCS214` → semester `691`, code `ITCS214`. Site spaces (`ICT Announcement`) have no prefix. */
const SHORTNAME = /^(\d{3})_(.+)$/;

const CourseRow = z.object({
  id: z.number().int().describe("MyCourses course id (courseid for Moodle functions)"),
  shortname: z.string(),
  code: z.string().nullable().describe("Course code such as ITCS214; null for site spaces"),
  name: z.string(),
  semester: z.object({ code: z.string(), label: z.string() }).nullable(),
  category: z.string().nullable(),
  start: z.string().nullable().describe("YYYY-MM-DD, Asia/Bangkok"),
  end: z.string().nullable().describe("YYYY-MM-DD, Asia/Bangkok"),
  progress: z.number().nullable(),
  siteSpace: z.boolean().describe("A faculty news space (ICT Announcement, Registration News, Internship Opportunities), not a class"),
});
const CoursesOutput = z.object({
  classification: z.string(),
  newestSemester: z.object({ code: z.string(), label: z.string() }).nullable(),
  courses: z.array(CourseRow),
});
type CoursesOutput = z.infer<typeof CoursesOutput>;

const bangkokDate = (unix?: number) =>
  unix ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date(unix * 1000)) : null;

export function courseRows(classification: string, courses: EnrolledCourse[]): CoursesOutput {
  const rows = courses.map((c) => {
    const m = SHORTNAME.exec(c.shortname);
    return {
      id: c.id,
      shortname: c.shortname,
      code: m ? m[2] : null,
      name: c.fullname,
      semester: m ? { code: m[1], label: semesterLabel(m[1]) } : null,
      category: (c.coursecategory ? textContent(parseDocument(c.coursecategory, { decodeEntities: true })) : null),
      start: bangkokDate(c.startdate),
      end: bangkokDate(c.enddate),
      progress: c.progress ?? null,
      siteSpace: !m,
    };
  });
  const newest = newestSemester(rows.flatMap((r) => (r.semester ? [r.semester.code] : [])));
  return { classification, newestSemester: newest ? { code: newest, label: semesterLabel(newest) } : null, courses: rows };
}

const courses: Operation<{ classification: string }> = {
  id: "mycourses.courses",
  platform: "mycourses",
  service: "mycourses",
  title: "My MyCourses courses",
  summary: "Which courses (classes) am I enrolled in on MyCourses this semester, with course ids and semester codes?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      classification: {
        type: "string",
        enum: ["inprogress", "all", "future", "past", "hidden"],
        default: "inprogress",
        description: "Moodle's timeline grouping; inprogress = the current semester",
      },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(CoursesOutput),
  docs: `Lists the student's MyCourses (Moodle) courses through \`core_course_get_enrolled_courses_by_timeline_classification\`.

**Returns** one row per course: the MyCourses course \`id\` (the \`courseid\` every Moodle function wants), \`code\` and \`semester\` parsed from the shortname prefix (\`691_ITCS214\` = ITCS214 in semester \`691\` = 1/2026), dates in Asia/Bangkok, Moodle \`progress\` (null when completion tracking is off, which is the norm here) and \`siteSpace\`.

**Reading it**

- \`siteSpace: true\` rows (ICT Announcement 847, ICT Registration News 848, ICT Internship Opportunities 849) are faculty news spaces, not classes; read their forums for announcements.
- \`newestSemester\` is the teaching semester: semester codes are \`YYn\` with YY = Buddhist-era year mod 100 and n = 1, 2 or 3 (summer), so \`691\` = 1/2026 and \`692\` = 2/2026.
- MyCourses removes old enrolments after each semester: \`past\` is usually empty, and previous-year courses live on a separate archive site this server does not read.
- Enrolment on MyCourses is not proof of registration; e-Registration is the record of what is registered.
- \`category\` such as "1 of 2026 - ICT - 2nd" ends with the cohort's year of study.

**Related:** \`mycourses.attendance\`; Moodle functions such as \`moodle.mod_assign_get_assignments\` (by course id), \`moodle.core_calendar_get_action_events_by_timesort\` (what is due), \`moodle.gradereport_user_get_grade_items\` (coursework marks).

**Example:** \`{}\` for this semester, \`{"classification": "all"}\` for everything still listed.`,
  examples: [{ classification: "inprogress" }],
  run: async (ctx, { classification }) => courseRows(classification, await enrolled(ctx.moodle, classification)),
  text: (out: CoursesOutput) =>
    out.courses.map((c) => `${c.id}  ${c.siteSpace ? "(site space)" : `${c.semester!.code} ${c.code}`}  ${c.name}`).join("\n") || "No courses.",
};

const attendance: Operation<{ course?: string }> = {
  id: "mycourses.attendance",
  platform: "mycourses",
  service: "mycourses",
  title: "Class attendance",
  summary: "Was I present or absent in class? Attendance per meeting, counts and percentage for this semester's courses.",
  kind: "read",
  input: {
    type: "object",
    properties: {
      course: { type: "string", description: 'Course code such as "ITCS214", or a MyCourses course id. Omit for every current course.' },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(AttendanceOutput),
  docs: `Class attendance from MyCourses' custom page \`/course/attendance.php?id=<courseid>\` (HTML; there is no Moodle web-service function, and \`mod_attendance\` is not installed). Only the current (teaching) semester is available: the courses come from \`mycourses.courses\` (in progress, shortname \`NNN_CODE\`, newest semester prefix).

**Returns** per course: every scheduled meeting of the student's own section (including make-ups; dates can repeat) with status \`attend\`, \`late\`, \`leave\`, \`absent\` or \`unrecorded\`; \`counts\`; \`recorded\` (meetings not \`unrecorded\`); \`percent\` = (attend + late + leave) / recorded, two decimals, null when nothing is recorded; \`lastRecordedDate\`; \`banner\` (MyCourses' own "Your attendance a/r (p%)") and a \`warning\` if the banner and the rows disagree. Courses whose page could not be read are listed in \`errors\`, without hiding the others.

**Reading it**

- \`unrecorded\` ("-" on the site) means the teacher has not recorded that meeting yet, not that the student was absent. Recording often lags weeks behind, so say how far recording goes (\`lastRecordedDate\`).
- Leave counts as attended in MyCourses' percentage. Late and leave appear only in some courses.
- There is no attendance anywhere else (portal, Student Information, Moodle functions).
- To be excused for a missed class, the In-Class Absence form goes to the instructor within 7 working days (see the portal's forms).

**Example:** \`{"course": "ITCS214"}\`, or \`{}\` for every course.`,
  examples: [{}, { course: "ITCS214" }],
  run: (ctx, { course }) =>
    getAttendance(
      {
        moodle: ctx.moodle,
        fetchPage: (path) => ctx.session.request("mycourses", path),
        resignIn: () => ctx.session.resignIn("mycourses"),
      },
      { course },
    ),
  text: attendanceText,
};

export const operations: Operation[] = [courses, attendance];
