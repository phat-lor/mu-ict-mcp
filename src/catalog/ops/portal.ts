import { parseDocument } from "htmlparser2";
import type { AnyNode, Element } from "domhandler";
import { findAll, findOne, getAttributeValue } from "domutils";
import { z } from "zod";
import type { Page } from "../../auth/sso.ts";
import { bangkokToday, parseSemester, semester, semesterFrom, semesterInput, teachingSemester, termWindow } from "../semester.ts";
import { courseCode } from "../course.ts";
import { byId, hasClass } from "../html.ts";
import type { Context, Operation } from "../types.ts";

// Student portal (student.ict.mahidol.ac.th/portal): JSON page methods for the timetable, calendar and
// memo, and static pages for forms, staff contacts and rules.

const BASE = "https://student.ict.mahidol.ac.th/portal/";
const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

class PortalError extends Error {}

// ---------- dates and semesters ----------

const ms = (date: string) => Date.parse(`${date}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const addDays = (date: string, n: number) => iso(ms(date) + n * DAY_MS);
const weekday = (date: string) => WEEKDAYS[new Date(ms(date)).getUTCDay()];

function checkDate(name: string, date: string): string {
  if (Number.isNaN(ms(date)) || iso(ms(date)) !== date) throw new PortalError(`${name} "${date}" is not a valid YYYY-MM-DD date.`);
  return date;
}

type RangeArgs = { from?: string; to?: string; semester?: string };

function resolveRange(args: RangeArgs, today: string, fallback: (today: string) => [string, string], maxDays: number) {
  let from: string;
  let to: string;
  let code: string | undefined;
  if (args.semester) {
    if (args.from || args.to) throw new PortalError("Give either semester or from/to, not both.");
    code = parseSemester(args.semester, { today });
    ({ from, to } = termWindow(code));
  } else if (args.from || args.to) {
    // Only `to`: from is the op's default start, as its schema says.
    from = args.from ? checkDate("from", args.from) : fallback(today)[0];
    to = checkDate("to", args.to ?? addDays(from, 6));
  } else {
    [from, to] = fallback(today);
  }
  if (to < from) throw new PortalError(`to (${to}) is before from (${from}).`);
  if ((ms(to) - ms(from)) / DAY_MS > maxDays) throw new PortalError(`The range ${from}..${to} is longer than ${maxDays} days; ask for a shorter one.`);
  return { from, to, ...(code && { semester: semester(code) }) };
}

// ---------- page methods ----------

/** `{"d": …}` of a page-method reply. Failures come back as the HTML "Page Unavailable" page, never JSON. */
export function pageMethodData(page: Page, method: string): unknown {
  const body = page.body.trimStart();
  if (page.status >= 400 || !body.startsWith("{")) {
    throw new PortalError(`The portal's ${method} failed (HTTP ${page.status}${body.startsWith("<") ? ', "Page Unavailable" HTML' : ""}).`);
  }
  const json = JSON.parse(body) as { d?: unknown };
  if (!json || typeof json !== "object" || !("d" in json)) throw new PortalError(`The portal's ${method} reply has no "d" field.`);
  return json.d;
}

const callMethod = async (ctx: Context, path: string, body: unknown) =>
  pageMethodData(await ctx.session.request("portal", `/portal/${path}`, { json: body }), path.split("/").pop()!);

// ---------- class rows (both endpoints) ----------

const CLASS_TYPES = { N: "normal", M: "make-up", C: "cancelled", R: "room-change" } as const;
type ClassType = (typeof CLASS_TYPES)[keyof typeof CLASS_TYPES];
const isClassType = (t: string): t is keyof typeof CLASS_TYPES => t in CLASS_TYPES;
const COURSE_TEXT = /^([A-Z]{2,4}\d{3})\s*\((\d+)\)\s*(.*)$/;

/** `"ITGE102 (1) Digital Mindfulness and Time Manageme"` → code, section, name (cut at ~50 chars by the portal). */
export function splitCourse(text: string): { code: string | null; section: string | null; name: string } {
  const m = COURSE_TEXT.exec(text.trim());
  return m ? { code: m[1], section: String(Number(m[2])), name: m[3].trim() } : { code: null, section: null, name: text.trim() };
}

// ---------- portal.timetable ----------

type RawClass = { type: string; text: string; classStart: string; classEnd: string; room?: string; instructor?: string; date?: string };

const ClassRow = z.object({
  date: z.string().describe("YYYY-MM-DD, Asia/Bangkok"),
  weekday: z.string(),
  start: z.string().describe("HH:mm, 24 h"),
  end: z.string().describe("HH:mm, 24 h"),
  type: z.enum(["normal", "make-up", "cancelled", "room-change"]),
  code: z.string().nullable(),
  section: z.string().nullable(),
  name: z.string().describe("Course name, cut at about 50 characters by the portal"),
  room: z.string().describe('"" when the portal gives no room (TBA)'),
  instructors: z.array(z.string()),
  semester: z.string().describe("Semester code derived from the date, e.g. 691 = 1/2026"),
});
type ClassRow = z.infer<typeof ClassRow>;

const TimetableOutput = z.object({
  from: z.string(),
  to: z.string(),
  semester: z.object({ code: z.string(), label: z.string() }).optional(),
  classes: z.array(ClassRow),
  counts: z.object({ normal: z.number(), "make-up": z.number(), cancelled: z.number(), "room-change": z.number() }),
  note: z.string().optional(),
});
type TimetableOutput = z.infer<typeof TimetableOutput>;

/**
 * GetClassSchedule reply → rows in [from, to]. The server widens any request to
 * [1st of the start month − 7 d, last of the end month + 8 d], so the reply is filtered here.
 * Term-boundary bug: the new term's first week can come twice, once with instructor "".
 * Dedupe on (date, text, start, end, type), keeping the row with an instructor; never across types.
 */
export function parseClassSchedule(d: Record<string, RawClass[]>, from: string, to: string): ClassRow[] {
  const kept = new Map<string, RawClass & { date: string }>();
  for (const [key, list] of Object.entries(d)) {
    for (const raw of list) {
      const date = raw.date ?? key;
      if (date < from || date > to) continue;
      const k = [date, raw.text, raw.classStart, raw.classEnd, raw.type].join("|");
      const prev = kept.get(k);
      if (!prev || (!prev.instructor?.trim() && raw.instructor?.trim())) kept.set(k, { ...raw, date });
    }
  }
  return [...kept.values()]
    .map((r) => ({
      date: r.date,
      weekday: weekday(r.date),
      start: r.classStart,
      end: r.classEnd,
      // The portal's own modal shows anything that is not M/C/R as "Normal Class".
      type: isClassType(r.type) ? CLASS_TYPES[r.type] : ("normal" as ClassType),
      ...splitCourse(r.text),
      room: (r.room ?? "").trim(),
      instructors: (r.instructor ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      semester: teachingSemester(r.date),
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start) || (a.code ?? "").localeCompare(b.code ?? ""));
}

const EMPTY_TIMETABLE =
  "No class sessions in this range (the portal session was checked and is signed in). The timetable never contains exams: " +
  "midterm/final weeks and breaks are empty, and a future semester is empty until the student is registered. " +
  "Exam dates: portal.calendar.";

type TimetableArgs = RangeArgs & { course?: string; changesOnly: boolean };

async function timetable(ctx: Context, args: TimetableArgs): Promise<TimetableOutput> {
  const range = resolveRange(args, bangkokToday(), (today) => {
    const monday = addDays(today, -((new Date(ms(today)).getUTCDay() + 6) % 7));
    return [monday, addDays(monday, 6)];
  }, 366);
  const fetch = async () => (await callMethod(ctx, "ClassSchedule.aspx/GetClassSchedule", { startDate: range.from, endDate: range.to })) as Record<string, RawClass[]>;
  let d = await fetch();
  // Signed out, the method answers {"d":{}} with 200: an empty reply needs a session check.
  if (Object.keys(d ?? {}).length === 0 && (await ctx.session.verifySignedIn("portal"))) d = await fetch();
  const inRange = parseClassSchedule(d ?? {}, range.from, range.to);
  let classes = inRange;
  let note = EMPTY_TIMETABLE;
  if (args.course) {
    const want = courseCode(args.course);
    classes = classes.filter((c) => c.code === want);
    // Other courses meet in the range but not this one: most often a mistyped code.
    if (classes.length === 0 && inRange.length > 0) {
      const codes = [...new Set(inRange.flatMap((c) => c.code ?? []))].sort();
      note = `No ${want} sessions in this range; courses with sessions in it: ${codes.join(", ")}. Check the code, or ask for another range.`;
    }
  }
  if (args.changesOnly) classes = classes.filter((c) => c.type !== "normal");
  const counts = { normal: 0, "make-up": 0, cancelled: 0, "room-change": 0 };
  for (const c of classes) counts[c.type]++;
  return { ...range, classes, counts, ...(classes.length === 0 && { note }) };
}

const TYPE_MARK: Record<ClassType, string> = { normal: "", "make-up": " [MAKE-UP]", cancelled: " [CANCELLED]", "room-change": " [ROOM CHANGED]" };

function timetableText(out: TimetableOutput): string {
  const lines = [`Classes ${out.from} to ${out.to}${out.semester ? ` (semester ${out.semester.label})` : ""}`];
  for (const c of out.classes) {
    lines.push(`${c.date} ${c.weekday} ${c.start}-${c.end}  ${c.code ?? ""} (${c.section ?? "?"}) ${c.name}  ${c.room || "room TBA"}${TYPE_MARK[c.type]}${c.instructors.length ? `  ${c.instructors.join(", ")}` : ""}`);
  }
  if (out.note) lines.push("", out.note);
  return lines.join("\n");
}

const DATE_SCHEMA = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const SEMESTER_SCHEMA = semesterInput({
  note: "Whole semester instead of from/to: from its class-begin date to the day before the next one begins (finals and the break included)",
});

const timetableOp: Operation<TimetableArgs> = {
  id: "portal.timetable",
  platform: "portal",
  service: "portal",
  title: "Class timetable: sessions, make-up classes, cancellations, room changes",
  summary: "When and where are my classes, with lecturers, make-up classes, cancellations and room changes?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      from: { ...DATE_SCHEMA, description: "First day, YYYY-MM-DD (Asia/Bangkok). Default: Monday of this week." },
      to: { ...DATE_SCHEMA, description: "Last day, inclusive. Default: from + 6 days." },
      semester: SEMESTER_SCHEMA,
      course: { type: "string", description: 'Only this course code, e.g. "ITCS214".' },
      changesOnly: { type: "boolean", default: false, description: "Only make-up, cancelled and room-change sessions." },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(TimetableOutput),
  docs: `The student's own class sessions from the portal's weekly schedule (\`ClassSchedule.aspx/GetClassSchedule\`). This is the most complete timetable source: regular sessions, make-ups, cancellations (including the system cancels of midterm week), room changes, rooms and lecturers. With no arguments it returns this week (Monday to Sunday).

**Returns** \`classes\` sorted by date and time, each with \`date\`, \`weekday\`, \`start\`/\`end\` (24 h), \`type\`, \`code\`, \`section\`, \`name\`, \`room\`, \`instructors\` (a list: many courses are team-taught) and \`semester\` (code derived from the date, e.g. \`691\` = 1/2026), plus \`counts\` per type.

**Reading it**

- \`type\`: \`normal\`; \`make-up\` (an extra session, usually replacing a cancelled one; the portal does not say which); \`cancelled\` (the session is NOT held; every session of midterm week is cancelled this way); \`room-change\` (the regular session is held, \`room\` is the NEW room; it replaces the normal row). A \`make-up\` and a \`cancelled\` row in the same slot can both be real (a make-up that was later cancelled).
- **Exams are never here.** Midterm and final weeks and breaks come back empty; use \`portal.calendar\` for exam dates and holidays.
- An empty result is real: the session is checked when the reply is empty (signed out, the portal silently answers with nothing). A future semester is empty until the student is registered.
- \`name\` is cut at about 50 characters by the portal; join with other services on \`semester\` + \`code\`, never on the name.
- \`room: ""\` means no room was given (TBA). \`instructors\` can be empty in the first week of a term; ask for that month alone to get them.
- The portal itself widens every request to whole months plus about a week each side; this operation trims the reply back to \`from\`..\`to\`.

**Related:** \`portal.calendar\` (holidays, exams, academic events), \`mycourses.attendance\` (presence per session), \`portal.forms\` (absence form for a missed class), \`portal.staff_contacts\` (who handles make-up/cancel questions).

**Examples:** \`{}\` (this week), \`{"from": "2026-11-02", "to": "2026-11-06"}\`, \`{"semester": "current", "changesOnly": true}\`, \`{"semester": "1/2026", "course": "ITCS214"}\`.`,
  examples: [{ changesOnly: false }, { semester: "current", changesOnly: true }, { from: "2026-11-02", to: "2026-11-06", changesOnly: false }],
  run: timetable,
  text: timetableText,
};

// ---------- portal.calendar ----------

type RawNote = { type: string; text: string; color?: string; time?: string; room?: string };

const TAG = /^\[([A-Z&]+)\]\s*/;
const TERM = String.raw`(\d{1,2})\s*\/\s*(\d{4})`;
const LABELS: { kind: string; re: RegExp }[] = [
  { kind: "classes-begin", re: new RegExp(String.raw`^(?:Undergraduate program: )?(?:Classes?|Class) begin(?:s)?,?\s*(?:\(?Semester\s*)?${TERM}`, "i") },
  { kind: "classes-begin", re: new RegExp(String.raw`^Summer Semester \(${TERM}\)`, "i") },
  { kind: "classes-begin", re: new RegExp(String.raw`^Semester starts \[${TERM}\]`, "i") },
  { kind: "classes-begin", re: new RegExp(String.raw`^เปิดภาคการศึกษา\s*${TERM}`) },
  { kind: "midterm", re: new RegExp(String.raw`^Midterm(?: Exam| for semester)?\s*${TERM}(?:\s*\(Day\s*(\d+)\))?`, "i") },
  { kind: "final", re: new RegExp(String.raw`^Final(?: Exam| for semester)?\s*${TERM}(?:\s*\(Day\s*(\d+)\))?`, "i") },
  { kind: "registration", re: new RegExp(String.raw`^(Regular |Late |Add[-/]Drop )?Registration for semester ${TERM}\s*\(Day\s*(\d+)\)`, "i") },
  { kind: "withdrawal", re: new RegExp(String.raw`^Withdrawal(?: Registration)? for semester ${TERM}\s*\(Day\s*(\d+)\)`, "i") },
];

export type AcademicLabel = { kind: string; term: string; code: string; day?: number; graduate?: boolean };

/**
 * Hand-typed Google Calendar titles → what they announce: one leading
 * [TAG] and "ICT&DST-" dropped, Buddhist years (3/2567) and the "Final Exam12/2024" typo handled.
 */
export function parseAcademicLabel(text: string): AcademicLabel | null {
  let t = text.trim();
  const tag = TAG.exec(t)?.[1];
  t = t.replace(TAG, "").replace(/^ICT&DST-/, "").replace(/\s+/g, " ");
  for (const { kind, re } of LABELS) {
    const m = re.exec(t);
    if (!m) continue;
    const reg = kind === "registration";
    const [n, y, day] = reg ? [m[2], m[3], m[4]] : [m[1], m[2], m[3]];
    const tt = semesterFrom(Number(n), Number(y));
    if (!tt) return null;
    const variant = reg ? (m[1] ?? "").trim().toLowerCase() : "";
    const k = !variant ? kind : variant.startsWith("add") ? "add-drop" : `${variant}-registration`;
    return { kind: k, term: tt.label, code: tt.code, ...(day && { day: Number(day) }), ...(tag === "GR" && { graduate: true }) };
  }
  return null;
}

/** "8:30 AM" → "08:30". */
function to24h(s: string): string | null {
  const m = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(s.trim());
  if (!m) return null;
  const h = (Number(m[1]) % 12) + (m[3].toUpperCase() === "PM" ? 12 : 0);
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

const CalendarEvent = z.object({
  date: z.string(),
  kind: z.enum(["academic", "holiday", "class"]),
  text: z.string(),
  label: z
    .object({ kind: z.string(), term: z.string(), code: z.string(), day: z.number().optional(), graduate: z.boolean().optional() })
    .optional()
    .describe("academic only: classes-begin, midterm, final, registration kinds, withdrawal"),
  type: z.enum(["normal", "make-up", "cancelled", "room-change"]).optional(),
  code: z.string().nullable().optional(),
  section: z.string().nullable().optional(),
  name: z.string().optional(),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  room: z.string().optional(),
});
type CalendarEvent = z.infer<typeof CalendarEvent>;

const TermSummary = z.object({
  term: z.string(),
  code: z.string(),
  classesBegin: z.string().nullable(),
  midterm: z.tuple([z.string(), z.string()]).nullable(),
  final: z.tuple([z.string(), z.string()]).nullable(),
});
type TermSummary = z.infer<typeof TermSummary>;

const CalendarOutput = z.object({
  from: z.string(),
  to: z.string(),
  semester: z.object({ code: z.string(), label: z.string() }).optional(),
  events: z.array(CalendarEvent),
  terms: z.array(TermSummary).describe("Term milestones found in the range's academic labels"),
  warnings: z.array(z.string()).optional(),
});
type CalendarOutput = z.infer<typeof CalendarOutput>;

/** `"2026-8-3"` → `"2026-08-03"` (GetCalendarEvents keys are not zero-padded). */
export function padDateKey(key: string): string {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(key);
  if (!m) throw new PortalError(`Unexpected calendar date key "${key}".`);
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

export function parseCalendarNotes(notes: Record<string, RawNote[]>, from: string, to: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  for (const [key, list] of Object.entries(notes)) {
    const date = padDateKey(key);
    if (date < from || date > to) continue;
    for (const n of list) {
      const text = n.text.trim();
      if (n.type === "H") events.push({ date, kind: "holiday", text });
      else if (n.type === "A") {
        const label = parseAcademicLabel(text);
        events.push({ date, kind: "academic", text, ...(label && { label }) });
      } else if (isClassType(n.type)) {
        const [s, e] = (n.time ?? "").split(/\s+-\s+/);
        events.push({ date, kind: "class", text, type: CLASS_TYPES[n.type], ...splitCourse(text), start: s ? to24h(s) : null, end: e ? to24h(e) : null, room: (n.room ?? "").trim() });
      } else events.push({ date, kind: "academic", text }); // unknown type: keep, unlabelled
    }
  }
  return events.sort((a, b) => a.date.localeCompare(b.date) || (a.start ?? "").localeCompare(b.start ?? ""));
}

/** Classes-begin (non-graduate, latest of two), midterm and final spans per term named in the labels. */
export function termSummaries(events: CalendarEvent[]): TermSummary[] {
  const by = new Map<string, { code: string; begin: { date: string; graduate: boolean }[]; midterm: string[]; final: string[] }>();
  for (const e of events) {
    if (!e.label) continue;
    const t = by.get(e.label.term) ?? { code: e.label.code, begin: [], midterm: [], final: [] };
    by.set(e.label.term, t);
    if (e.label.kind === "classes-begin") t.begin.push({ date: e.date, graduate: !!e.label.graduate });
    if (e.label.kind === "midterm") t.midterm.push(e.date);
    if (e.label.kind === "final") t.final.push(e.date);
  }
  const span = (d: string[]): [string, string] | null => (d.length ? [d.reduce((a, b) => (a < b ? a : b)), d.reduce((a, b) => (a > b ? a : b))] : null);
  return [...by.entries()]
    .map(([termLabel, t]) => {
      const ug = t.begin.filter((b) => !b.graduate);
      const begins = (ug.length ? ug : t.begin).map((b) => b.date).sort();
      return { term: termLabel, code: t.code, classesBegin: begins.at(-1) ?? null, midterm: span(t.midterm), final: span(t.final) };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
}

type CalendarArgs = RangeArgs & { include: ("academic" | "holiday" | "class")[] };

async function calendar(ctx: Context, args: CalendarArgs): Promise<CalendarOutput> {
  const range = resolveRange(args, bangkokToday(), (today) => [today, addDays(today, 30)], 730);
  const warnings: string[] = [];
  const fetchAll = async () => {
    const notes: Record<string, RawNote[]> = {};
    // The method refuses ranges where endDate − startDate > 364 days.
    for (let start = range.from; start <= range.to; start = addDays(start, 365)) {
      const end = [addDays(start, 364), range.to].sort()[0];
      const body = { startDate: start, endDate: end };
      let d = (await callMethod(ctx, "StudentPortal.aspx/GetCalendarEvents", body)) as { notes?: Record<string, RawNote[]>; complete?: boolean };
      if (d?.complete === false) d = (await callMethod(ctx, "StudentPortal.aspx/GetCalendarEvents", body)) as typeof d; // the page retries once too
      if (d?.complete === false) warnings.push(`The portal said some calendar sources could not be read for ${start}..${end}; events may be missing.`);
      Object.assign(notes, d?.notes ?? {});
    }
    return parseCalendarNotes(notes, range.from, range.to);
  };
  let events = await fetchAll();
  // Signed out, the reply silently drops the student's classes: check before trusting "no classes".
  if (args.include.includes("class") && !events.some((e) => e.kind === "class") && (await ctx.session.verifySignedIn("portal"))) events = await fetchAll();
  const terms = termSummaries(events);
  events = events.filter((e) => args.include.includes(e.kind));
  return { ...range, events, terms, ...(warnings.length && { warnings }) };
}

function calendarText(out: CalendarOutput): string {
  const lines = [`Calendar ${out.from} to ${out.to}`];
  for (const e of out.events) {
    if (e.kind === "class") lines.push(`${e.date} ${e.start ?? "?"}-${e.end ?? "?"} ${e.text} ${e.room || "room TBA"}${TYPE_MARK[e.type!]}`);
    else lines.push(`${e.date} ${e.kind === "holiday" ? "[holiday] " : ""}${e.text}`);
  }
  for (const t of out.terms) {
    lines.push(`Term ${t.term} (${t.code}): classes begin ${t.classesBegin ?? "?"}, midterm ${t.midterm?.join("..") ?? "?"}, final ${t.final?.join("..") ?? "?"}`);
  }
  for (const w of out.warnings ?? []) lines.push(`Warning: ${w}`);
  return lines.join("\n");
}

const calendarOp: Operation<CalendarArgs> = {
  id: "portal.calendar",
  platform: "portal",
  service: "portal",
  title: "Academic calendar, holidays and exams",
  summary: "When are exams, holidays, semester start and faculty events (and my classes) in a date range?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      from: { ...DATE_SCHEMA, description: "First day, YYYY-MM-DD. Default: today (Asia/Bangkok)." },
      to: { ...DATE_SCHEMA, description: "Last day, inclusive (at most 730 days after from). Default: from + 6 days when only from is given, else today + 30." },
      semester: SEMESTER_SCHEMA,
      include: {
        type: "array",
        items: { type: "string", enum: ["academic", "holiday", "class"] },
        uniqueItems: true,
        default: ["academic", "holiday", "class"],
        description: "Which events to return: academic (exams, classes begin, faculty events), holiday, class (the student's own sessions).",
      },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(CalendarOutput),
  docs: `The portal home page's month calendar (\`StudentPortal.aspx/GetCalendarEvents\`): the faculty's academic calendar and public holidays merged with the student's own class sessions.

**Returns** \`events\` sorted by date: \`kind\` \`academic\` (exams, "Class Begin", job fairs, orientation, talks…), \`holiday\`, or \`class\` (\`type\`, \`code\`, \`section\`, \`name\`, \`start\`/\`end\` 24 h, \`room\`). Academic events that name a term carry \`label\`: \`{kind: classes-begin | midterm | final | regular-registration | late-registration | add-drop | registration | withdrawal, term: "1/2026", code: "691", day?}\`. \`terms\` summarises each term named in the range: \`classesBegin\`, \`midterm\` and \`final\` as [first day, last day] (always computed from all academic events, even when \`include\` hides them).

**Reading it**

- Multi-day events are one event per day with "(DayN)"; DayN counts calendar days, weekends included. \`final[1]\` is the last exam day (end of the semester's exams). Do not infer the last day of classes from finals. Check the faculty academic calendar because makeup days can intervene.
- The labels are hand-typed and inconsistent (Buddhist years like 3/2567, typos like "Final Exam12/2024", missing "Class Begin" for some terms, e.g. 1/2026, whose classes began 2026-08-03). \`classesBegin: null\` means no such event, not that the term has no start.
- \`academic\` mixes academic dates and social events; only \`label\` identifies exams and term dates. Exam **rooms and seats** are not here (Student Information exam schedule).
- Registration windows stopped being published here after 3/2024; use e-Registration or the public academic calendar.
- Future terms are published only a few months ahead; an empty far future is normal.
- Class events are the same sessions as \`portal.timetable\` but without lecturers; prefer that operation for classes. If no class events come back, the session is checked first, so none means none in range.
- \`warnings\` appear when the portal reports an incomplete source (a Google calendar or its database could not be read).

**Related:** \`portal.timetable\`, \`portal.today_memo\`.

**Examples:** \`{}\` (next 30 days), \`{"semester": "current", "include": ["academic", "holiday"]}\` (exam dates and holidays this semester), \`{"from": "2026-12-01", "to": "2027-01-31"}\`.`,
  examples: [{ include: ["academic", "holiday", "class"] }, { semester: "current", include: ["academic", "holiday"] }],
  run: calendar,
  text: calendarText,
};

// ---------- portal.today_memo ----------

const MemoOutput = z.object({ hasEvent: z.boolean(), text: z.string(), links: z.array(z.string()) });
type MemoOutput = z.infer<typeof MemoOutput>;

const BIDI = /[‎‏‪-‮⁦-⁩]/g;

export function parseMemo(d: unknown): MemoOutput {
  const m = d as { hasEvent?: unknown; text?: unknown };
  if (!m || typeof m.hasEvent !== "boolean") throw new PortalError("The portal's GetTodayMemo reply has an unexpected shape.");
  const text = typeof m.text === "string" ? m.text.replace(BIDI, "").trim() : "";
  const links = [...text.matchAll(/https?:\/\/[^\s<>"']+/g)].map((x) => x[0].replace(/[.,;:!?)\]]+$/, ""));
  return { hasEvent: m.hasEvent, text, links };
}

const memoOp: Operation = {
  id: "portal.today_memo",
  platform: "portal",
  service: "portal",
  title: "Today's memo",
  summary: "What is today's announcement (memo) on the student portal home page?",
  kind: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: z.toJSONSchema(MemoOutput),
  docs: `The single "today memo" bubble on the portal home page (\`StudentPortal.aspx/GetTodayMemo\`). It is the portal's only announcement surface: there is no news list.

**Returns** \`hasEvent\`, \`text\` (a Google Calendar event title the faculty sets for the day, bidi control characters removed) and \`links\` (URLs found in the text).

**Reading it**

- \`hasEvent: false\` means no memo today; it is not an error.
- The memo is the same for every student. Show \`links\` as plain URLs; they usually point to www.ict.mahidol.ac.th.
- For faculty-wide announcements beyond the memo, read the MyCourses site spaces (ICT Announcement) via \`mycourses.courses\` and the Moodle forum functions.

**Related:** \`portal.calendar\` (dated academic events).

**Example:** \`{}\`.`,
  examples: [{}],
  run: async (ctx) => parseMemo(await callMethod(ctx, "StudentPortal.aspx/GetTodayMemo", {})),
  text: (m: MemoOutput) => (m.hasEvent ? m.text : "No memo today."),
};

// ---------- static pages ----------

const isTag = (n: AnyNode): n is Element => n.type === "tag";

/** Text with <br> as a space and whitespace collapsed. */
function text(node: AnyNode): string {
  const parts: string[] = [];
  const walk = (n: AnyNode) => {
    if (n.type === "text") parts.push((n as unknown as { data: string }).data);
    else if (isTag(n)) {
      if (n.name === "br") parts.push(" ");
      else if (n.name !== "script" && n.name !== "style") n.children.forEach(walk);
    }
  };
  walk(node);
  return parts.join("").replace(/ /g, " ").replace(/\s+/g, " ").trim();
}

const byClass = (root: AnyNode[], name: string) => findAll((e) => hasClass(e, name), root);

async function staticPage(ctx: Context, path: string, anchor: string): Promise<AnyNode[]> {
  const page = await ctx.cache(`portal:${path}`, () => ctx.session.request("portal", `/portal/${path}`));
  return parseStaticPage(page, path, anchor);
}

export function parseStaticPage(page: Page, path: string, anchor: string): AnyNode[] {
  if (page.status >= 400) throw new PortalError(`The portal answered HTTP ${page.status} for ${path}.`);
  const doc = parseDocument(page.body, { decodeEntities: true }).children;
  const has = anchor.startsWith(".") ? byClass(doc, anchor.slice(1)).length > 0 : !!byId(doc, anchor.slice(1));
  if (!has) throw new PortalError(`${path} has no ${anchor} element; the page layout may have changed.`);
  return doc;
}

const absolute = (href: string) => new URL(href, BASE).href;

// ---------- portal.forms ----------

/** Form kinds by file name (labels are unreliable: the "Leave Form" thumbnail links the General Request Form). */
const FORM_KINDS: [RegExp, string][] = [
  [/In-Class Absence|ลาเรียน/i, "in-class-absence"],
  [/General Request|คำร้องทั่วไป/i, "general-request"],
  [/Make ?up Exam|ขอสอบใหม่/i, "make-up-exam"],
  [/Examination Review|ขอดูข้อสอบ/i, "exam-review"],
  [/Schedule Change/i, "schedule-change"],
  [/Academic Leave|ลาพักการศึกษา/i, "academic-leave"],
  [/Maintain|รักษาสภาพ/i, "maintain-status"],
  [/resign|ลาออก/i, "resign"],
  [/Editing Student Information|แก้ไข/i, "edit-student-information"],
  [/Late Tuition|ชำระค่าธรรมเนียมการศึกษาล่าช้า/i, "late-tuition-payment"],
  [/_Homework/i, "homework"],
  [/English-Exit-Exam/i, "english-exit-exam-substitute"],
  [/CHANGED DIRECTION OF EDUCATIONAL DOCUMENT/i, "document-request-announcement"],
  [/Confirmation-Letter/i, "study-confirmation-letter"],
  [/Internship Form/i, "internship"],
];

const Form = z.object({
  id: z.string().describe("<program>.<kind>, e.g. ict.in-class-absence"),
  kind: z.string().nullable(),
  program: z.enum(["ICT", "DST"]),
  language: z.enum(["en", "th"]),
  category: z.string(),
  title: z.string(),
  url: z.string(),
  popular: z.boolean().describe("Also linked from the Popular Forms thumbnails"),
});
type Form = z.infer<typeof Form>;

const PROGRAMS = [
  { accordion: "accordionict", program: "ICT", language: "en" },
  { accordion: "accordiondst", program: "DST", language: "th" },
] as const;

export function parseForms(doc: AnyNode[]): Form[] {
  const popular = new Set(
    byClass(doc, "thumbnail-row").flatMap((row) => findAll((e) => e.name === "a" && !!e.attribs.href, row.children)).map((a) => absolute(a.attribs.href)),
  );
  const forms: Form[] = [];
  for (const p of PROGRAMS) {
    const acc = byId(doc, p.accordion);
    if (!acc) throw new PortalError(`FormDownload.aspx has no #${p.accordion}; the page layout may have changed.`);
    for (const item of byClass(acc.children, "accordion-item")) {
      const title = byClass(item.children, "accordion-title")[0];
      const collapse = byClass(item.children, "accordion-collapse")[0];
      if (!title || !collapse) continue;
      const links = findAll((e) => e.name === "a" && !!e.attribs.href, collapse.children);
      links.forEach((a, i) => {
        const url = absolute(a.attribs.href);
        const file = decodeURIComponent(url.split("/").pop()!);
        const kind = FORM_KINDS.find(([re]) => re.test(file))?.[1] ?? null;
        forms.push({
          id: `${p.program.toLowerCase()}.${kind ?? `${collapse.attribs.id}-${i + 1}`}`,
          kind,
          program: p.program,
          language: p.language,
          category: text(title),
          title: text(a),
          url,
          popular: popular.has(url),
        });
      });
    }
  }
  return forms;
}

const AbsenceRules = z.object({
  forms: z.object({ ICT: z.string().nullable(), DST: z.string().nullable() }),
  decidedBy: z.string(),
  handIn: z.string(),
  onePerSubject: z.string(),
  types: z.array(z.object({ type: z.string(), when: z.string(), attach: z.string() })),
  notTheSame: z.string(),
  questions: z.string(),
});

const FormsOutput = z.object({ forms: z.array(Form), inClassAbsence: AbsenceRules });
type FormsOutput = z.infer<typeof FormsOutput>;

/** From the form's own text; the URLs come from the live page. */
function absenceRules(forms: Form[]): z.infer<typeof AbsenceRules> {
  const url = (program: string) => forms.find((f) => f.program === program && f.kind === "in-class-absence")?.url ?? null;
  return {
    forms: { ICT: url("ICT"), DST: url("DST") },
    decidedBy: "The course instructor (the form is addressed to them; they tick Allow / Not allow).",
    handIn:
      "Give the filled, signed form to the course instructor (on paper or by email, as the instructor prefers). The portal has no online submission and the form names no email address.",
    onePerSubject: "One form per subject; several leave dates of that subject can go in its table.",
    types: [
      { type: "Sick leave", when: "Within 7 working days after the sick leave", attach: "Medical certificate" },
      { type: "Business leave (representing the Faculty or University)", when: "3 working days BEFORE the event", attach: "Confirmation letter from the ICT Faculty, the University or the advisor (advisor signature)" },
      { type: "Make-up conflict", when: "Within 7 working days after the make-up is announced in MyCourses", attach: "The conflicting make-up subject's code, name, section and instructor" },
      { type: "Others", when: "As early as possible", attach: "Supporting document; approval is at the instructor's discretion" },
    ],
    notTheSame:
      "Not e-Registration's Leave button: that is a leave of absence from studies for a whole semester (the Request of Academic Leave form, a registry process). A missed exam needs the Make-up Exam form at the ICT counter instead.",
    questions: 'Staff contact for attendance: portal.staff_contacts topic "Class attendance".',
  };
}

type FormsArgs = { program: "ICT" | "DST" | "all"; query?: string };

const formsOp: Operation<FormsArgs> = {
  id: "portal.forms",
  platform: "portal",
  service: "portal",
  title: "Request forms (leave, sick leave, petitions, make-up exam)",
  summary: "Which form do I need (sick leave / class absence, make-up exam, petition, leave of absence…) and where do I download it?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      program: { type: "string", enum: ["ICT", "DST", "all"], default: "all", description: "ICT = international program (English forms), DST = Thai program (Thai forms)." },
      query: { type: "string", description: "Only forms whose title, category or id contains this text (case-insensitive)." },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(FormsOutput),
  docs: `The downloadable request forms of the portal's Form Download page, plus the rules for the in-class absence (sick leave) form.

**Returns** \`forms\`: \`id\` (\`<program>.<kind>\`, e.g. \`ict.in-class-absence\`, \`ict.make-up-exam\`, \`ict.general-request\`, \`ict.academic-leave\`), \`kind\`, \`program\` (ICT international / DST Thai), \`language\`, \`category\`, \`title\`, \`url\` (a PDF, downloadable without sign-in) and \`popular\`. \`inClassAbsence\`: who decides, deadlines per absence type, attachments, how to hand it in.

**Reading it**

- Every form is a non-fillable PDF: download, fill, sign, hand in. Nothing can be submitted online through the portal or this server.
- **Missed a class (sick, representing the faculty, make-up clash):** \`ict.in-class-absence\` / \`dst.in-class-absence\` to the course instructor, within 7 working days (sick, with a medical certificate) or 3 working days before (business). The page's "Popular Forms → Leave Form" thumbnail wrongly links the General Request Form; use the \`in-class-absence\` id.
- **Missed an exam:** \`make-up-exam\` (to the ICT counter; decided by the Deputy Dean). **Leave of absence for a semester:** \`academic-leave\` (registry, needs guardian consent). **Exam review:** within 1 week after scores are announced. **Section change:** by the end of week 1.
- Transcripts, certificates and student cards are requested by Google Form only since 2024-09-02 (\`document-request-announcement\` is an announcement, not a form).
- Instructor names for the absence form: \`portal.timetable\` (\`instructors\`).

**Related:** \`portal.staff_contacts\`, \`portal.rules\`, \`portal.timetable\`.

**Examples:** \`{}\`, \`{"program": "ICT", "query": "absence"}\`.`,
  examples: [{ program: "all" }, { program: "ICT", query: "absence" }],
  run: async (ctx, { program, query }) => {
    let forms = parseForms(await staticPage(ctx, "FormDownload.aspx", "#accordionict"));
    const inClassAbsence = absenceRules(forms);
    if (program !== "all") forms = forms.filter((f) => f.program === program);
    if (query) {
      const q = query.toLowerCase();
      forms = forms.filter((f) => `${f.id} ${f.title} ${f.category}`.toLowerCase().includes(q));
    }
    return { forms, inClassAbsence };
  },
  text: (out: FormsOutput) =>
    [...out.forms.map((f) => `${f.id}  ${f.title}  ${f.url}`), "", `In-class absence: ${out.inClassAbsence.handIn}`].join("\n"),
};

// ---------- portal.staff_contacts ----------

const Contact = z.object({
  topic: z.string(),
  topics: z.array(z.string()),
  people: z.array(z.string()).describe('First name with nickname, e.g. "Warunthorn (P\' Nuu Ma)"'),
  emails: z.array(z.string()),
  line: z.string().nullable().describe("LINE link, when given"),
});
type Contact = z.infer<typeof Contact>;
const StaffOutput = z.object({ contacts: z.array(Contact), note: z.string() });
type StaffOutput = z.infer<typeof StaffOutput>;

export function parseStaffContacts(doc: AnyNode[]): Contact[] {
  const rows = byClass(doc, "contact-row");
  if (rows.length === 0) throw new PortalError("StaffContacts.aspx has no .contact-row; the page layout may have changed.");
  return rows.map((row) => {
    const topic = text(byClass(row.children, "catagory")[0] ?? row); // sic: the page's class name
    const people = byClass(row.children, "name-text").map(text);
    const contact = findAll((e) => hasClass(e, "contact-name") && hasClass(e, "semi5-regular"), row.children);
    const emails = contact.flatMap((c) => text(c).match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []);
    const line = findAll((e) => e.name === "a" && /line\.me/.test(e.attribs.href ?? ""), row.children)[0];
    return { topic, topics: topic.split("/").map((s) => s.trim()).filter(Boolean), people, emails, line: line ? getAttributeValue(line, "href")! : null };
  });
}

const STAFF_NOTE =
  "These are faculty staff (education and registry services), not lecturers; lecturer emails are not published on the portal. " +
  'The "Class attendance / Section change" address is copied exactly as the page shows it, and it may contain a typo; ' +
  "for attendance questions the other attendance contact is an alternative.";

type StaffArgs = { topic?: string };

const staffOp: Operation<StaffArgs> = {
  id: "portal.staff_contacts",
  platform: "portal",
  service: "portal",
  title: "Staff contacts by topic",
  summary: "Whom do I email about registration, schedule, make-up/cancel, attendance, exams, internships or advisors?",
  kind: "read",
  input: {
    type: "object",
    properties: { topic: { type: "string", description: 'Only rows whose topic contains this text, e.g. "attendance", "transcript", "internship".' } },
    additionalProperties: false,
  },
  output: z.toJSONSchema(StaffOutput),
  docs: `The portal's Staff Contact page: "What you need help with → who to contact".

**Returns** \`contacts\`, one per topic row: \`topic\` (as shown) and \`topics\` (split on "/"), \`people\` (first name and nickname), \`emails\`, and \`line\` (the registry's LINE link).

**Reading it**

- Topics: registration / student ID / certificate / transcript / name or address change (registry team, shared address and LINE); class schedule / MyCourses / examination; class make-up / cancel; class attendance / section change; class attendance; suggestions / senior project / capstone / English exit exam; student activities; internships; advisors.
- These are staff for follow-up questions. Forms still go where the form says (absence → the instructor; make-up exam and petitions → the ICT counter), see \`portal.forms\`.
- Lecturers are not listed and their emails are not on the portal; \`portal.timetable\` gives lecturer names only.
- Never send email for the student: draft it and let them send it.

**Related:** \`portal.forms\`, \`portal.timetable\`.

**Examples:** \`{}\`, \`{"topic": "attendance"}\`.`,
  examples: [{}, { topic: "attendance" }],
  run: async (ctx, { topic }) => {
    let contacts = parseStaffContacts(await staticPage(ctx, "StaffContacts.aspx", ".contact-row"));
    if (topic) contacts = contacts.filter((c) => c.topic.toLowerCase().includes(topic.toLowerCase()));
    return { contacts, note: STAFF_NOTE };
  },
  text: (out: StaffOutput) => [...out.contacts.map((c) => `${c.topic}: ${c.people.join(" / ")} ${c.emails.join(", ")}${c.line ? ` LINE ${c.line}` : ""}`), "", out.note].join("\n"),
};

// ---------- portal.rules ----------

const RuleDoc = z.object({
  title: z.string(),
  url: z.string().nullable().describe("null: listed on the page without a link"),
  external: z.boolean(),
  reachable: z.boolean().describe('false: the link exists but the server rejects it (an "&" in the path) or there is no link'),
});
const RuleGroup = z.object({ id: z.string(), title: z.string(), documents: z.array(RuleDoc) });
const RulesOutput = z.object({
  groups: z.array(RuleGroup),
  infographics: z.array(z.object({ title: z.string(), url: z.string() })),
});
type RulesOutput = z.infer<typeof RulesOutput>;

export function parseRules(doc: AnyNode[]): RulesOutput {
  const acc = byId(doc, "accordionRules")!;
  const groups = byClass(acc.children, "accordion-item").flatMap((item) => {
    const collapse = byClass(item.children, "accordion-collapse")[0];
    const title = byClass(item.children, "accordion-title")[0];
    if (!collapse || !title) return [];
    const documents = byClass(collapse.children, "accordion-link-row").flatMap((row) => {
      const a = findOne((e) => e.name === "a", row.children);
      if (!a) return [];
      const href = a.attribs.href?.trim();
      const url = href ? absolute(href) : null;
      const external = !!url && !url.startsWith(BASE);
      // IIS rejects any "&" in a portal path (HTTP 400), encoded or not.
      return [{ title: text(a), url, external, reachable: !!url && (external || !new URL(url).pathname.includes("&")) }];
    });
    return [{ id: collapse.attribs.id, title: text(title), documents }];
  });
  const infographics = findAll((e) => e.name === "button" && /openModal/.test(e.attribs.onclick ?? ""), doc).flatMap((b) => {
    const img = findOne((e) => e.name === "img" && !!e.attribs.src, b.children);
    return img ? [{ title: img.attribs.alt ?? "", url: absolute(img.attribs.src) }] : [];
  });
  return { groups, infographics };
}

type RulesArgs = { query?: string };

const rulesOp: Operation<RulesArgs> = {
  id: "portal.rules",
  platform: "portal",
  service: "portal",
  title: "Rules, regulations and announcements",
  summary: "Where are the university and faculty rules (attendance, dress code, cheating, generative AI, tuition fees, scholarships, make-up exams)?",
  kind: "read",
  input: {
    type: "object",
    properties: { query: { type: "string", description: "Only documents and infographics whose title contains this text (case-insensitive)." } },
    additionalProperties: false,
  },
  output: z.toJSONSchema(RulesOutput),
  docs: `The portal's Rules and Regulations page: a document list and rule infographics.

**Returns** \`groups\` (\`MURule\` university regulations, \`MUAnnouncement\` university announcements, \`ICTAnnouncement\` faculty announcements, \`TuitionAnnouncement\` tuition fees by intake year) each with \`documents\` (\`title\`, \`url\`, \`external\`, \`reachable\`), and \`infographics\` (quick guides as PNG images: class attendance, dress code, code of conduct, no smoking, disciplinary action, academic dishonesty, generative-AI guideline, penalties).

**Reading it**

- Titles are mostly Thai; group titles are Thai followed by English. Documents are PDFs; this operation lists them, it does not read their contents.
- \`url: null\`: the page lists the document without a link. \`reachable: false\` with a URL: the portal rejects that path (an "&" in the file name), so the file cannot be downloaded.
- Tuition documents are per intake ("ID68" = students who entered in B.E. 2568 = 2025).
- The faculty's make-up exam rule for absent students (B.E. 2566) is in \`ICTAnnouncement\`; the same PDF is listed in Thai and English.
- The infographics are images: only their titles are machine-readable.
- Full university regulations: https://op.mahidol.ac.th/ea/regulations/.

**Related:** \`portal.forms\`, \`portal.staff_contacts\`.

**Examples:** \`{}\`, \`{"query": "tuition"}\`.`,
  examples: [{}, { query: "tuition" }],
  run: async (ctx, { query }) => {
    const out = parseRules(await staticPage(ctx, "Rules.aspx", "#accordionRules"));
    if (!query) return out;
    const q = query.toLowerCase();
    return {
      groups: out.groups.map((g) => ({ ...g, documents: g.documents.filter((d) => d.title.toLowerCase().includes(q)) })).filter((g) => g.documents.length),
      infographics: out.infographics.filter((i) => i.title.toLowerCase().includes(q)),
    };
  },
  text: (out: RulesOutput) =>
    [
      ...out.groups.flatMap((g) => [`## ${g.title}`, ...g.documents.map((d) => `- ${d.title}${d.url ? (d.reachable ? `  ${decodeURI(d.url)}` : "  (unreachable)") : "  (no link)"}`)]),
      ...(out.infographics.length ? ["## Infographics", ...out.infographics.map((i) => `- ${i.title}  ${i.url}`)] : []),
    ].join("\n"),
};

export const operations: Operation[] = [timetableOp, calendarOp, memoOp, formsOp, staffOp, rulesOp];
