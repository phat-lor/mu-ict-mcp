import { findAll, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { z } from "zod";
import { courseCode } from "../course.ts";
import { parseSemester, semester, semesterFromText, semesterInput } from "../semester.ts";
import type { Operation } from "../types.ts";


const index = "https://www.ict.mahidol.ac.th/en/student/teaching-services/";
const uploads = new URL("/en/wp-content/uploads/2026/", index).href;
const schedule = uploads + "12/69-2_ICT_Class-Schedule_V.3_Up22.12.2026.pdf";
const academic = uploads + "03/Announcement-of-The-Faculty-of-ICT_2026.pdf";
const fees = uploads + "04/Calendar-of-Registration-and-Fee-Payment-in-2026-Academic-year-ICT.pdf";

const Source = z.object({
  kind: z.enum(["classes", "academic", "registration"]),
  url: z.string(), title: z.string(), revision: z.string().nullable(),
});
type Source = z.infer<typeof Source>;

/** Keep all matching releases. A newer link must never inherit an older PDF's rows. */
export function discover(html: string, code: string): Source[] {
  const year = semester(code).label.split("/")[1];
  const links = new Map<string, Source>();
  for (const a of findAll(e => e.name === "a" && !!e.attribs.href, parseDocument(html).children)) {
    const url = URL.parse(a.attribs.href, index);
    if (!url || url.origin !== new URL(index).origin || url.username || url.password || !/\.pdf$/i.test(url.pathname)) continue;
    url.hash = "";
    const title = textContent(a).replace(/\s+/g, " ").trim();
    const name = url.pathname.split("/").at(-1)!;
    const label = (title + " " + name).replace(/[-_]/g, " ");
    if (/\b(?:dst|graduate|master|phd)\b/i.test(label)) continue;
    const kind = /class\s+schedule/i.test(label) ? "classes"
      : /registration|fee payment/i.test(label) ? "registration"
      : /academic calendar|announcement of the faculty of ict/i.test(label) ? "academic" : null;
    if (!kind) continue;
    if (kind === "classes") {
      const term = semesterFromText(name)?.code ?? semesterFromText(title)?.code;
      if (term !== code || !/ict/i.test(label)) continue;
    } else if (!label.includes(year)) continue;
    const revision = /(?:^|[_ -])(v\.?\d+(?:[_ -]up[.\d]+)?)/i.exec(name.replace(/\.pdf$/i, ""))?.[1] ?? null;
    links.set(url.href, { kind, url: url.href, title: title || name, revision });
  }
  return [...links.values()];
}

const Meeting = z.object({
  course: z.string(), section: z.string(), day: z.string(), start: z.string(), end: z.string(),
  room: z.string(), lecturers: z.array(z.string()), note: z.string().nullable(),
});
const Window = z.object({ event: z.string(), from: z.iso.date(), to: z.iso.date(), source: z.string() });
const Output = z.object({
  semester: z.object({ code: z.string(), label: z.string() }),
  index: z.string(), sources: z.array(Source), indexAvailable: z.boolean(),
  coverage: z.string(), timezone: z.literal("Asia/Bangkok"),
  meetings: z.array(Meeting), dates: z.array(Window), warnings: z.array(z.string()),
});

// Public ICT 2/2026 section 1, year two, selected rows on page 4 of revision 3.
// This small reviewed snapshot does not infer other sections, recurrence or enrollment.
function meeting(course: string, section: string, day: string, start: string, end: string, room: string, lecturers: string[], note: string | null = null) {
  return { course, section, day, start, end, room, lecturers, note };
}
const meetings = [
  meeting("ITLG221", "1A", "Tue", "09:00", "12:00", "IT302", ["Rob"]),
  meeting("ITLG221", "1B", "Tue", "09:00", "12:00", "IT311", ["Paul"]),
  meeting("ITLG221", "1C", "Tue", "09:00", "12:00", "IT331", ["Steve"]),
  meeting("ITCS227", "1", "Tue", "13:00", "16:00", "Lab106", ["Suppawong", "Peter S."]),
  meeting("ITCS226", "1", "Wed", "09:00", "12:00", "IT321", ["Vasaka"]),
  meeting("ITCS255", "1", "Thu", "10:30", "12:30", "Lab106", ["Sirawich"]),
  meeting("ITCS223", "1", "Fri", "08:30", "10:30", "IT304", ["Wudhichart", "Jidapa"], "Lecture"),
  meeting("ITCS223", "1", "Fri", "10:30", "12:30", "Lab105", ["Wudhichart", "Jidapa"], "Lab"),
  meeting("ITCS224", "1", "Fri", "13:30", "16:30", "IT305", ["Srisupa", "Morakot", "Pattaraporn"]),
  meeting("ITCS225", "1", "Sat", "09:00", "12:00", "IT311", ["Kanoksak", "Peter S."], "Confirm start and recurrence. Jan 9 conflicts with the midterm annotation."),
  meeting("ITCS225", "1", "Sat", "13:00", "16:00", "IT311", ["Kanoksak", "Peter S."], "Mar 13 start shown. Confirm recurrence with the faculty."),
];
const dates = [
  ["Registration", "2026-12-14", "2026-12-31", fees],
  ["Regular payment", "2026-12-14", "2027-01-03", fees],
  ["Late registration", "2027-01-01", "2027-01-15", fees],
  ["Add/drop", "2027-01-04", "2027-01-15", fees],
  ["Late payment request", "2027-01-04", "2027-01-15", fees],
  ["Withdrawal", "2027-01-18", "2027-04-16", fees],
  ["Teaching period", "2027-01-04", "2027-04-24", academic],
  ["Midterms", "2027-03-01", "2027-03-06", academic],
  ["Makeup period", "2027-04-26", "2027-05-01", academic],
  ["Finals", "2027-05-03", "2027-05-15", academic],
].map(([event, from, to, source]) => ({ event, from, to, source }));

const reviewed: Source[] = [
  { kind: "classes", url: schedule, title: "ICT 2/2026 page 4", revision: "v3, 2026-12-22" },
  { kind: "academic", url: academic, title: "2026 academic calendar", revision: null },
  { kind: "registration", url: fees, title: "2026 registration and payment", revision: "2026-04-10" },
];

export function facultyPlan(code: string, html: string | null, course?: string): z.infer<typeof Output> {
  const sources = discover(html ?? "", code);
  const warnings = ["Public program information only. Confirm your registered section and course-specific exam dates separately."];
  if (html === null) warnings.push("Faculty index unavailable. Revision freshness could not be checked.");
  const accepted = new Set<string>();
  if (code === "692") {
    for (const entry of reviewed) {
      const listed = sources.filter(s => s.kind === entry.kind);
      if (listed.some(s => s.url !== entry.url)) {
        warnings.push("Unreviewed or conflicting " + entry.kind + " publication. Check the linked PDFs. Older rows withheld.");
        continue;
      }
      if (!listed.length) {
        warnings.push("Using a previously reviewed " + entry.kind + " PDF. Its link was not verified on the current index.");
        sources.push(entry);
      }
      accepted.add(entry.url);
    }
  }
  if (!sources.length) warnings.push("No matching documents found. Check the faculty index directly.");
  const rows = accepted.has(schedule) ? meetings.filter(m => !course || m.course === courseCode(course)) : [];
  if (course && !rows.length) warnings.push("No reviewed matching row. This cannot establish whether the course is offered.");
  return {
    semester: semester(code), index, sources, indexAvailable: html !== null,
    coverage: accepted.has(schedule) ? "Selected year 2, section 1 rows, v3 page 4 (22 Dec 2026). Other sections and electives may exist." : "No reviewed class rows for these publications.",
    timezone: "Asia/Bangkok", meetings: rows, dates: dates.filter(d => accepted.has(d.source)), warnings,
  };
}

export function facultyCalendar(get: (url: string) => Promise<{ body: string }>): Operation<{ semester: string; course?: string }> {
  return {
    id: "public.faculty_calendar", service: null, platform: "public", kind: "read",
    title: "Published ICT class schedule, exams and registration calendar",
    summary: "Which schedules, rooms, lecturers, exam weeks and registration deadlines has ICT published?",
    input: { type: "object", properties: {
      semester: { ...semesterInput(), default: "next" },
      course: { type: "string", pattern: "^[A-Za-z]{4}[ -]?\\d{3}$" },
    }, additionalProperties: false },
    output: z.toJSONSchema(Output),
    docs: `Discovers public faculty documents by semester from Teaching Services. Reviewed structured dates cover 2/2026 and selected year-two section 1 meetings from page 4. Other terms return matching links. Check coverage and warnings. Dates use Bangkok time and include both endpoints. Matching URLs cannot detect in-place PDF changes. An omitted course does not prove non-offering. Personal records are separate in portal.timetable and eregistration.registration.`,
    examples: [{ semester: "692" }, { semester: "2/2026", course: "ITCS214" }],
    async run(_ctx, args) {
      const code = parseSemester(args.semester);
      const html = await get(index).then(r => r.body, () => null);
      return facultyPlan(code, html, args.course);
    },
  };
}
