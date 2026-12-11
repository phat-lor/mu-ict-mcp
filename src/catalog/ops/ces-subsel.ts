import { parseDocument } from "htmlparser2";
import type { AnyNode, Document, Element } from "domhandler";
import { findAll, findOne, textContent } from "domutils";
import { z } from "zod";
import type { Page } from "../../auth/sso.ts";
import { semesterFromText } from "../semester.ts";
import { byId, clean, hasClass, monthIndex } from "../html.ts";
import type { Context, Operation } from "../types.ts";

// Two one-page WebForms apps whose whole read side is a single GET:
// - Course Evaluation (CES) MainStd.aspx.
// - Subject Selection Menu.aspx.
// Both send a signed-out request to their own Default.aspx; the services have no
// isSignedOutPage, so the operations detect it and sign in again once themselves.

export class PageError extends Error {}
class SignedOutError extends PageError {}

const Semester = z.object({ code: z.string().describe("YYn code, e.g. 691"), label: z.string().describe("n/YYYY, Gregorian academic year") });

/** Bangkok wall-clock parts → ISO 8601 with +07:00. */
function bangkokIso(y: string, mon: string, d: string, h: number, min: string): string | null {
  const month = monthIndex(mon);
  if (month < 0) return null;
  return `${y}-${String(month + 1).padStart(2, "0")}-${d.padStart(2, "0")}T${String(h).padStart(2, "0")}:${min}:00+07:00`;
}

/** CES `Nov 25, 2026 12:00AM` → ISO. */
function cesTime(text: string): string | null {
  const m = /^([A-Za-z]{3}) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2}) ?([AP]M)$/i.exec(text.trim());
  if (!m) return null;
  const h = (Number(m[4]) % 12) + (m[6].toUpperCase() === "PM" ? 12 : 0);
  return bangkokIso(m[3], m[1], m[2], h, m[5]);
}

/** Subject Selection `24 Nov 2026 17:00` → ISO. */
function selectionTime(text: string): string | null {
  const m = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2})$/.exec(text.trim());
  return m ? bangkokIso(m[3], m[2], m[1], Number(m[4]), m[5]) : null;
}

// ---- DOM helpers ----

const isTag = (n: AnyNode): n is Element => n.type === "tag";
const cells = (row: Element) => row.children.filter((c): c is Element => isTag(c) && c.name === "td");

function textById(root: Document | Element, id: string): string | null {
  const e = byId(root, id);
  return e ? clean(textContent(e)) : null;
}
/** First element under `root` whose id matches (ids inside repeaters end with `_<name>_<i>`). */
function byIdPattern(root: Element, re: RegExp): Element | null {
  return findOne((e) => re.test(e.attribs.id ?? ""), root.children);
}
function textByIdPattern(root: Element, re: RegExp): string | null {
  const e = byIdPattern(root, re);
  return e ? clean(textContent(e)) : null;
}
function rows(table: Element): Element[] {
  return findAll((e) => e.name === "tr", table.children);
}
/** Text of `el` without the text inside elements that `skip` matches. */
function textExcept(el: Element, skip: (e: Element) => boolean): string {
  const walk = (nodes: AnyNode[]): string =>
    nodes.map((n) => (n.type === "text" ? n.data : isTag(n) && !skip(n) ? walk(n.children) : "")).join("");
  return clean(walk(el.children));
}
const num = (text: string | null) => {
  const m = /-?\d+(\.\d+)?/.exec(text ?? "");
  return m ? Number(m[0]) : null;
};

function checkPage(page: Page, signedOut: boolean, app: string): Document {
  if (signedOut) throw new SignedOutError(`${app} is signed out (redirected to its login page).`);
  if (page.status >= 400) throw new PageError(`${app} answered HTTP ${page.status}.`);
  return parseDocument(page.body, { decodeEntities: true });
}

/** GET a page and parse it; if the app's own session ended (its Default.aspx), sign in again once. */
async function readPage<T>(ctx: Context, service: string, path: string, parse: (page: Page) => T): Promise<T> {
  try {
    return parse(await ctx.session.request(service, path));
  } catch (e) {
    if (!(e instanceof SignedOutError)) throw e;
    await ctx.session.resignIn(service);
    return parse(await ctx.session.request(service, path));
  }
}

// ---- ces.pending ----

const CesCourse = z.object({
  no: z.number().int().nullable(),
  code: z.string().describe("Course code, e.g. ITCS214"),
  name: z.string(),
  state: z
    .enum(["locked", "open", "evaluated"])
    .describe("locked: button disabled (Learning Support survey first, or outside the period); open: can be evaluated now; evaluated: done"),
  evaluatedText: z.string().nullable().describe("What the Evaluated Date cell shows once done, as written (format unverified)"),
  error: z.string().nullable().describe("Per-course message from CES (e.g. about the instructor), if any"),
});
export const CesOutput = z.object({
  semester: Semester.nullable().describe("Semester being evaluated (the teaching semester)"),
  period: z
    .object({
      start: z.string().nullable().describe("ISO 8601, +07:00"),
      end: z.string().nullable().describe("ISO 8601, +07:00"),
      open: z.boolean().nullable().describe("Now within [start, end]; null if the dates could not be read"),
      text: z.string(),
    })
    .nullable(),
  statusText: z.string().nullable().describe("CES's red status line; empty (null) while the period is open"),
  learningSupport: z.object({
    pending: z.boolean().describe("The one-off Learning Support Evaluation is still to do; it unlocks the course buttons"),
    message: z.string().nullable(),
  }),
  courses: z.array(CesCourse),
  counts: z.object({ total: z.number().int(), evaluated: z.number().int(), open: z.number().int(), locked: z.number().int() }),
  outstanding: z.boolean().describe("Anything left to do: Learning Support survey or any course not evaluated"),
  note: z.string().nullable(),
});
export type CesOutput = z.infer<typeof CesOutput>;

const CES = "ContentPlaceHolder1_";
const GRADES_NOTE =
  "Until every evaluation is done, myprofile hides this semester's grades (GradeView notice #body_note4std); see myprofile.grades. " +
  "Evaluations are submitted by the student at https://cur.ict.mahidol.ac.th/ces/ (this server does not submit them).";

export function parseCesPage(page: Page, now = new Date()): CesOutput {
  const signedOut = /\/ces\/Default\.aspx$/i.test(new URL(page.url).pathname) || page.body.includes("lkbOAuthLogin");
  const doc = checkPage(page, signedOut, "Course Evaluation (CES)");
  const title = textById(doc, `${CES}labtitle`);
  if (title === null) throw new PageError("The CES page has no semester title (#ContentPlaceHolder1_labtitle); its layout may have changed.");

  const periodText = textById(doc, `${CES}labPeriod`);
  let period: CesOutput["period"] = null;
  if (periodText) {
    const m = /:\s*(.+?) to (.+)$/.exec(periodText);
    const start = m ? cesTime(m[1]) : null;
    const end = m ? cesTime(m[2]) : null;
    const open = start && end ? now >= new Date(start) && now <= new Date(end) : null;
    period = { start, end, open, text: periodText };
  }

  const learningMsg = textById(doc, `${CES}labdispLearningMsg`);
  const learningSupport = { pending: byId(doc, `${CES}lkbLearningEval`) !== null || !!learningMsg, message: learningMsg || null };

  const courses: CesOutput["courses"] = [];
  const table = byId(doc, `${CES}gdvStdEva`);
  for (const row of table ? rows(table) : []) {
    const td = cells(row);
    if (td.length < 4) continue; // EmptyDataText row
    const button = byIdPattern(row, /_gdvStdEva_lkbEvaluate_\d+$/);
    const errorEl = byIdPattern(row, /_gdvStdEva_labInsErr_\d+$/);
    if (!button && !errorEl) continue; // header row (No. | Subject | Evaluated Date)
    const state = !button ? "evaluated" : button.attribs.href && !hasClass(button, "aspNetDisabled") ? "open" : "locked";
    const rest = textExcept(td[3], (e) => e === button || e === errorEl);
    const code = clean(textContent(td[1]));
    if (!code) throw new PageError("A CES course row has no course code; the table layout may have changed.");
    courses.push({
      no: num(clean(textContent(td[0]))),
      code,
      name: clean(textContent(td[2])),
      state,
      evaluatedText: state === "evaluated" && rest ? rest : null,
      error: (errorEl && clean(textContent(errorEl))) || null,
    });
  }

  const counts = {
    total: courses.length,
    evaluated: courses.filter((c) => c.state === "evaluated").length,
    open: courses.filter((c) => c.state === "open").length,
    locked: courses.filter((c) => c.state === "locked").length,
  };
  const outstanding = learningSupport.pending || counts.evaluated < counts.total;
  return {
    semester: semesterFromText(title),
    period,
    statusText: textById(doc, `${CES}labEventStatus`) || null,
    learningSupport,
    courses,
    counts,
    outstanding,
    note: !table
      ? "CES shows no course table (no evaluation round is set up, or the layout changed)."
      : outstanding
        ? GRADES_NOTE
        : null,
  };
}

function cesText(out: CesOutput): string {
  const lines = [
    `Course evaluation, semester ${out.semester?.label ?? "?"}` +
      (out.period ? ` — period ${out.period.text.replace(/^[^:]*:\s*/, "")}${out.period.open === null ? "" : out.period.open ? " (open)" : " (closed)"}` : ""),
  ];
  if (out.statusText) lines.push(out.statusText);
  lines.push(`Learning Support survey: ${out.learningSupport.pending ? "PENDING (unlocks the course evaluations)" : "done"}`);
  lines.push(`${out.counts.evaluated}/${out.counts.total} courses evaluated`);
  for (const c of out.courses) {
    lines.push(`  ${c.code}  ${c.state}${c.evaluatedText ? ` ${c.evaluatedText}` : ""}${c.error ? ` [${c.error}]` : ""}  ${c.name}`);
  }
  if (out.note) lines.push("", out.note);
  return lines.join("\n");
}

const cesPending: Operation<Record<string, never>> = {
  id: "ces.pending",
  platform: "ces",
  service: "course-evaluation",
  title: "Course evaluations still to do",
  summary: "Which course evaluations (CES) do I still have to complete this semester, and until when?",
  kind: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: z.toJSONSchema(CesOutput),
  docs: `The Course Evaluation System (CES, \`cur.ict.mahidol.ac.th/ces/\`) state for the current semester, from one GET of \`MainStd.aspx\`. CES shows only the semester being evaluated; there is no history.

**Returns** \`semester\` (\`{code: "691", label: "1/2026"}\`), the evaluation \`period\` (ISO start/end in +07:00, \`open\` computed from the clock, plus CES's own text), \`statusText\` (CES's red status line, null while the period is open), \`learningSupport\`, one row per registered course with \`state\`, \`counts\`, and \`outstanding\`.

**Reading it**

- The **Learning Support Evaluation** is a one-off faculty survey each semester. While \`learningSupport.pending\` is true, every course button is disabled, so all courses show \`locked\`: the student must fill in that survey first, then evaluate each course.
- \`state\`: \`locked\` = button disabled (Learning Support first, or outside the period); \`open\` = can be evaluated now; \`evaluated\` = done (\`evaluatedText\` is what the "Evaluated Date" cell shows; its format has not been observed yet).
- \`error\` is a per-course message from CES (e.g. no instructor assigned); none has been observed.
- **Grades are withheld until CES is complete**: myprofile's GradeView hides the current semester's grades ("you didn't submit course evaluation"). If \`outstanding\` is true and the student asks about missing grades, this is the reason; see \`myprofile.grades\`.
- No courses and a \`note\` means CES has no round set up (between periods). \`period.open: false\` with courses still \`locked\`/\`open\` means the window passed; CES returns "closed" for late submissions.
- Evaluations are opinions submitted in the student's name on an external survey site; this server never submits them. Tell the student to go to https://cur.ict.mahidol.ac.th/ces/ (Learning Support form first, then each course's Evaluation button).
- Course codes join with e-Registration, the portal timetable and \`mycourses.courses\` (\`semester.code\` + code).

**Related:** \`myprofile.grades\` (withheld grades), \`mycourses.courses\` (the same semester's classes).

**Example:** \`{}\`.`,
  examples: [{}],
  run: (ctx) => readPage(ctx, "course-evaluation", "/ces/MainStd.aspx", (page) => parseCesPage(page)),
  text: cesText,
};

// ---- subjectselection.overview ----

const Category = z
  .object({
    no: z.string().describe("Curriculum group number: 1 General Education, 2 Specific Courses, 3 Free Elective"),
    name: z.string().nullable(),
    status: z.enum(["achieved", "needMoreCredits", "enrolled"]).nullable().describe("The badge colour: group requirement met / not met / already taken"),
  })
  .nullable();
const Offering = z.object({
  code: z.string(),
  name: z.string(),
  credit: z.number().nullable(),
  section: z.string().nullable().describe("Group (section) number"),
  instructors: z.array(z.string()),
  times: z.array(z.string()).describe("DDD HH:mm-HH:mm, Bangkok"),
  category: Category,
});
const CatalogSubject = Offering.extend({
  seats: z.number().nullable().describe("Seats remaining"),
  prerequisiteError: z.string().nullable().describe("Why the student may not take it (prerequisite), or null"),
  selectionGroup: z.string().nullable().describe("Selection-group heading, when the round has several (empty so far)"),
});
type Node = {
  code: string;
  sequence: string | null;
  name: string;
  minCredits: number | null;
  enrolledCredits: number | null;
  met: boolean | null;
  subjects: { code: string; name: string; credit: number | null }[];
  children: Node[];
};
const NodeSchema: z.ZodType<Node> = z.lazy(() =>
  z.object({
    code: z.string().describe("Structure code, e.g. 231"),
    sequence: z.string().nullable().describe("e.g. 2.2.1."),
    name: z.string(),
    minCredits: z.number().nullable(),
    enrolledCredits: z.number().nullable(),
    met: z.boolean().nullable(),
    subjects: z.array(z.object({ code: z.string(), name: z.string().describe("Upper case, truncated"), credit: z.number().nullable() })),
    children: z.array(NodeSchema),
  }),
);
export const SubselOutput = z.object({
  semester: Semester.nullable().describe("Semester of this selection round (the registration-target semester)"),
  window: z.object({
    from: z.string().nullable().describe("ISO 8601, +07:00"),
    to: z.string().nullable().describe("ISO 8601, +07:00"),
    open: z.boolean().describe("The server enables Start/Edit Selection now"),
    state: z.enum(["upcoming", "open", "closed"]),
    button: z.string().nullable().describe("Start Selection (nothing reserved yet) or Edit Selection"),
  }),
  criteria: z.array(z.object({ text: z.string(), limit: z.number().nullable(), unit: z.enum(["subject", "credit"]).nullable() })),
  curriculum: z.array(
    z.object({
      code: z.string().describe("100 General Education, 200 Specific Courses, 300 Free Elective"),
      name: z.string(),
      required: z.number().nullable(),
      enrolled: z.number().nullable().describe("Credits registered, including in progress"),
      earned: z.number().nullable().describe("Credits passed"),
      met: z.boolean().nullable().describe("earned >= required"),
      nodes: z.array(NodeSchema),
      subjects: z.array(z.object({ code: z.string(), name: z.string(), credit: z.number().nullable() })).describe("Subjects directly under the group (Free Elective)"),
    }),
  ),
  reservation: z.object({
    semester: Semester.nullable(),
    subjects: z.array(Offering),
    totals: z.array(z.object({ text: z.string(), met: z.boolean() })),
  }),
  catalog: z.object({ semester: Semester.nullable(), subjects: z.array(CatalogSubject) }),
});
export type SubselOutput = z.infer<typeof SubselOutput>;

const SS = "ContentPlaceHolder1_";
const BADGE_STATUS = { "badge-pass": "achieved", "badge-notpass": "needMoreCredits", "badge-enrolled": "enrolled" } as const;

function offering(row: Element): z.infer<typeof Offering> | null {
  const code = textByIdPattern(row, /_lbSubjectCode_\d+$/);
  if (!code) return null; // header, footer or "No Subject found"
  const nameEl = byIdPattern(row, /_lbSubjectName_\d+$/);
  const badge = findOne((e) => e.name === "span" && hasClass(e, "badge"), row.children);
  const status = badge ? (Object.keys(BADGE_STATUS) as (keyof typeof BADGE_STATUS)[]).find((c) => hasClass(badge, c)) : undefined;
  return {
    code,
    name: nameEl ? clean(textContent(nameEl)) : "",
    credit: num(textByIdPattern(row, /_lbCredit_\d+$/)),
    section: textByIdPattern(row, /_lbGroup_\d+$/) || null,
    instructors: findAll((e) => /_lbInstructorName_\d+$/.test(e.attribs.id ?? ""), row.children).map((e) => clean(textContent(e))).filter(Boolean),
    times: findAll((e) => /_lbClassDateTime_\d+$/.test(e.attribs.id ?? ""), row.children).map((e) => clean(textContent(e))).filter(Boolean),
    category: badge ? { no: clean(textContent(badge)), name: badge.attribs["data-bs-title"] || null, status: status ? BADGE_STATUS[status] : null } : null,
  };
}

function curriculumGroup(doc: Document, pane: Element, k: number): SubselOutput["curriculum"][number] {
  const code = pane.attribs.id.slice("nav-curriculum-".length);
  const header = (name: string) => textById(doc, `${SS}rptTabCurriculumGroupContent_${name}_${k}`);
  const required = num(header("lbGroupRequire"));
  const earned = num(header("lbGroupEarn")); // "Earned Credits E/R": the first number
  const group = {
    code,
    name: header("lbGroupName") ?? code,
    required,
    enrolled: num(header("lbGroupEnroll")),
    earned,
    met: required !== null && earned !== null ? earned >= required : null,
    nodes: [] as Node[],
    subjects: [] as Node["subjects"],
  };
  // The table is a flattened tree: each row names its parent (data-parent-row). Collapsed rows (d-none) are still data.
  const byCode = new Map<string, Node>();
  for (const row of findAll((e) => e.name === "tr" && e.attribs["data-row-id"] !== undefined, pane.children)) {
    const id = row.attribs.id ?? "";
    const parentCode = row.attribs["data-parent-row"] ?? code;
    const parent = parentCode === code ? null : byCode.get(parentCode);
    if (parentCode !== code && !parent) throw new PageError(`Curriculum row ${row.attribs["data-row-id"]} names an unknown parent ${parentCode}.`);
    if (id.endsWith("_trStructure")) {
      const node: Node = {
        code: row.attribs["data-row-id"],
        sequence: textByIdPattern(row, /_lbSequence$/) || null,
        name: textByIdPattern(row, /_lbStructureName$/) ?? "",
        minCredits: num(textByIdPattern(row, /_lbTypeCredit$/)),
        enrolledCredits: num(textByIdPattern(row, /_lbTotalCredit$/)),
        met: hasClass(row, "bg-pass") ? true : hasClass(row, "bg-notpass") ? false : null,
        subjects: [],
        children: [],
      };
      byCode.set(node.code, node);
      (parent ? parent.children : group.nodes).push(node);
    } else if (id.endsWith("_trSubject")) {
      const info = textByIdPattern(row, /_lbSubjectInfo$/) ?? "";
      const space = info.indexOf(" ");
      const subject = {
        code: space < 0 ? info : info.slice(0, space),
        name: space < 0 ? "" : info.slice(space + 1),
        credit: num(textByIdPattern(row, /_lbSubjectCredit$/)),
      };
      (parent ? parent.subjects : group.subjects).push(subject);
    }
  }
  return group;
}

export function parseSubselPage(page: Page, now = new Date()): SubselOutput {
  const signedOut = /\/SelectSubject\/Default\.aspx$/i.test(new URL(page.url).pathname) || page.body.includes("__doPostBack('lbtnLogin'");
  const doc = checkPage(page, signedOut, "Subject Selection");
  if (!byId(doc, `${SS}lbStdId`)) throw new PageError("This is not the Subject Selection dashboard (no #ContentPlaceHolder1_lbStdId); its layout may have changed.");

  const from = selectionTime(textById(doc, `${SS}lbSubjectSelectionAvailableFrom`) ?? "");
  const to = selectionTime(textById(doc, `${SS}lbSubjectSelectionAvailableTo`) ?? "");
  const button = byId(doc, `${SS}btnStartSelection`);
  const open = !!button && button.attribs.disabled === undefined && !hasClass(button, "aspNetDisabled");
  const state = open ? "open" : from && now < new Date(from) ? "upcoming" : "closed";

  const criteriaRoot = byId(doc, `${SS}divcriteria`);
  const criteria = (criteriaRoot ? findAll((e) => e.name === "li", criteriaRoot.children) : []).map((li) => {
    const text = clean(textContent(li));
    const m = /up to (\d+) (subject|credit)/i.exec(text);
    return { text, limit: m ? Number(m[1]) : null, unit: m ? (m[2].toLowerCase() as "subject" | "credit") : null };
  });

  const panes = findAll((e) => /^nav-curriculum-\d+$/.test(e.attribs.id ?? ""), doc.children);
  const curriculum = panes.map((pane, k) => curriculumGroup(doc, pane, k));

  const gridRows = (re: RegExp) => findAll((e) => e.name === "table" && re.test(e.attribs.id ?? ""), doc.children).flatMap((t) => rows(t).map((r) => [t, r] as const));
  const reservedSubjects = gridRows(/^ContentPlaceHolder1_rptConfirmSelection_gwSelectionSubject_\d+$/).flatMap(([, r]) => offering(r) ?? []);
  const totals = findAll((e) => /^ContentPlaceHolder1_rptMainCriteriaResult_lbConfirmMainCriteria_\d+$/.test(e.attribs.id ?? ""), doc.children).map((e) => {
    const k = e.attribs.id.slice(e.attribs.id.lastIndexOf("_") + 1);
    const icon = byId(doc, `${SS}rptMainCriteriaResult_divConfirmMainCriteriaIcon_${k}`);
    return { text: clean(textContent(e)), met: !!icon && !!findOne((i) => hasClass(i, "fa-check-circle"), icon.children) };
  });

  // Only the desktop GridViews: the hidden mobile repeater repeats every subject under other ids.
  const catalogSubjects = gridRows(/^ContentPlaceHolder1_rptAvailableSubjectGroup_gwAvailableSubject_\d+$/).flatMap(([table, r]) => {
    const o = offering(r);
    if (!o) return [];
    const g = table.attribs.id.slice(table.attribs.id.lastIndexOf("_") + 1);
    return [
      {
        ...o,
        seats: num(textByIdPattern(r, /_lbAvailable_\d+$/)),
        prerequisiteError: textByIdPattern(r, /_lbErrorPreRequiresit_\d+$/) || null,
        selectionGroup: textById(doc, `${SS}rptAvailableSubjectGroup_lbSubjectGroup_${g}`) || null,
      },
    ];
  });

  return {
    semester: semesterFromText(textById(doc, `${SS}lbSemester`) ?? "") ?? semesterFromText(textById(doc, `${SS}lbLatestSelection`) ?? ""),
    window: { from, to, open, state, button: button?.attribs.value ?? null },
    criteria,
    curriculum,
    reservation: { semester: semesterFromText(textById(doc, `${SS}lbLatestSelection`) ?? ""), subjects: reservedSubjects, totals },
    catalog: { semester: semesterFromText(textById(doc, `${SS}lbSemester`) ?? ""), subjects: catalogSubjects },
  };
}

function subselText(out: SubselOutput): string {
  const w = out.window;
  const lines = [
    `Subject selection round ${out.semester?.label ?? "?"}: ${w.state}, window ${w.from ?? "?"} to ${w.to ?? "?"}`,
    ...out.criteria.map((c) => `Criteria: ${c.text}`),
    "",
    "Curriculum groups (earned/required, enrolled):",
    ...out.curriculum.map((g) => `  ${g.code} ${g.name}: ${g.earned ?? "?"}/${g.required ?? "?"}, enrolled ${g.enrolled ?? "?"}${g.met ? " (met)" : ""}`),
    "",
    `Reserved for ${out.reservation.semester?.label ?? "?"}: ${out.reservation.subjects.map((s) => `${s.code} G.${s.section ?? "?"}`).join(", ") || "none"}`,
    "",
    `Catalog ${out.catalog.semester?.label ?? "?"}:`,
    ...out.catalog.subjects.map(
      (s) => `  ${s.code} G.${s.section ?? "?"}  ${s.credit ?? "?"} cr  ${s.times.join(", ") || "-"}  seats ${s.seats ?? "?"}${s.prerequisiteError ? `  [${s.prerequisiteError}]` : ""}  ${s.name}`,
    ),
  ];
  if (out.catalog.subjects.length === 0) lines.push("  (no subjects)");
  return lines.join("\n");
}

const subselOverview: Operation<Record<string, never>> = {
  id: "subjectselection.overview",
  platform: "subjectselection",
  service: "subject-selection",
  title: "Elective subject selection: window, curriculum credits, reservation, catalog",
  summary: "When is the elective subject selection window, what have I reserved, which electives are offered with seats, and how many credits do I have per curriculum group?",
  kind: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: z.toJSONSchema(SubselOutput),
  docs: `Everything on the Selective Subject Reservation dashboard (\`reg.ict.mahidol.ac.th/SelectSubject/Menu.aspx\`), from one GET. Students reserve seats in a few electives for the next semester during a short announced window; outside it the page is read-only.

**Returns**

- \`semester\`: the round's semester, which is the **registration-target** (next) semester, e.g. \`2/2026\` (\`692\`) while classes of \`1/2026\` are still running.
- \`window\`: \`from\`/\`to\` (ISO, +07:00), \`open\` (the server enables the Start/Edit Selection button), \`state\` (\`upcoming\` if now < from, \`open\`, else \`closed\`) and the button label (\`Start Selection\` = nothing reserved yet, \`Edit Selection\`). The window shown is the **latest configured round and stays after it closes**, so a past window means "no new round announced yet, the last one was …". Rounds can be 2 hours long.
- \`criteria\`: the round's rules, e.g. "Select up to 1 subject(s)" → \`limit: 1, unit: "subject"\` (credit limits also exist).
- \`curriculum\`: three groups — 100 General Education (≥ 30), 200 Specific Courses (≥ 84), 300 Free Elective (≥ 6) — with \`required\`, \`enrolled\` (credits registered, including in progress), \`earned\` (credits passed) and \`met\`. \`nodes\` is the structure tree (e.g. 230 Required Courses → 231 …) with each node's minimum, enrolled credits, \`met\` and the student's subjects; Free Elective subjects hang directly on the group (\`subjects\`). Subject names there are upper case and truncated; no grades (grades are in \`myprofile.grades\`, the full checklist in myprofile's curriculum report).
- \`reservation\`: subjects currently reserved for the round's semester, with section, instructors, times and \`totals\` (e.g. "1/1 subject", \`met\` when the criteria are satisfied). Empty = nothing reserved.
- \`catalog\`: subjects open for selection (the site's default view, which hides subjects already in the student's registration history), each with section, credits, instructors, \`times\` (\`THU 08:30-10:30\`), \`seats\` remaining, \`prerequisiteError\` (non-null = the student does not meet a prerequisite) and \`category\` (curriculum group badge: \`achieved\` = that group's requirement is already met, \`needMoreCredits\`, \`enrolled\` = already taken). A reserved subject still appears in the catalog.

**Reading it**

- Reservation is not registration: reserved electives are registered afterwards through e-Registration in the registration period.
- To answer "can I fit X", compare \`times\` with the next semester's timetable; the server also refuses clashes.
- Filter the catalog yourself (case-insensitive, by code, name, instructor or time); the site's own filter is case-sensitive.
- Reserving, removing or confirming subjects are writes that take or release scarce seats; this server does not do them. The student uses the site during the window.

**Related:** \`ces.pending\`; \`myprofile.grades\` (grades); \`mycourses.courses\` (current classes).

**Example:** \`{}\`.`,
  examples: [{}],
  run: (ctx) => readPage(ctx, "subject-selection", "/SelectSubject/Menu.aspx", (page) => parseSubselPage(page)),
  text: subselText,
};

export const operations: Operation[] = [cesPending, subselOverview];
