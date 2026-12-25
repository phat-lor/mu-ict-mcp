// Semester identity for every operation. Codes are `YYn`: Buddhist-era
// year mod 100, then term n (1, 2, 3 = summer). Labels are `n/YYYY` with the Gregorian academic year.
// Two "current" semesters: the teaching semester (latest term begun) and the
// registration-target semester (the one after it). Services that know better override them:
// MyCourses' newest `NNN_` prefix, the semesters e-Registration and e-Payment list.

export type Semester = { code: string; label: string };

/** Term n of academic year Y → code: (1, 2026) → `691`. */
export function semesterCode(n: number, year: number): string {
  return String(((year + 543) % 100) * 10 + n).padStart(3, "0");
}

/**
 * Gregorian academic year of a code. Codes keep only B.E. mod 100, so the century is a window:
 * 30–99 → B.E. 2530–2599, 00–29 → 2600–2629 (1987–2086), which keeps 993 → 001 in order.
 */
const yearOf = (code: string) => {
  const yy = Math.floor(Number(code) / 10);
  return (yy < 30 ? 2600 : 2500) + yy - 543;
};

/** Chronological order of codes, across the century wrap (993 < 001). */
const ordinal = (code: string) => yearOf(code) * 10 + (Number(code) % 10);

export function newestSemester(codes: string[]): string | undefined {
  return codes.reduce<string | undefined>((best, code) => !best || ordinal(code) > ordinal(best) ? code : best, undefined);
}

/** `691` → `1/2026`. */
export function semesterLabel(code: string): string {
  return `${Number(code) % 10}/${yearOf(code)}`;
}

export const semester = (code: string): Semester => ({ code, label: semesterLabel(code) });

/** Today's date (YYYY-MM-DD) in Asia/Bangkok. */
export const bangkokToday = (now = new Date()): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(now);

/** The semester after a code: 691 → 692 → 693 → 701; 993 → 001. */
export function nextSemester(code: string): string {
  const n = Number(code) % 10;
  return n < 3 ? semesterCode(n + 1, yearOf(code)) : semesterCode(1, yearOf(code) + 1);
}

/** The semester before a code: 701 → 693 → 692 → 691. */
export function previousSemester(code: string): string {
  const n = Number(code) % 10;
  return n > 1 ? semesterCode(n - 1, yearOf(code)) : semesterCode(3, yearOf(code) - 1);
}

/** Class-begin dates from the faculty calendar and portal notes. */
const CLASSES_BEGIN: Record<string, string> = { "683": "2026-06-04", "691": "2026-08-03", "692": "2027-01-04", "693": "2027-05-31" };

/**
 * First day of a term (YYYY-MM-DD): the verified class-begin date when known, otherwise the month
 * estimate 1/Y = 1 Aug Y, 2/Y = 1 Jan Y+1, 3/Y (summer) = 1 Jun Y+1.
 */
function termStart(code: string): string {
  const n = Number(code) % 10;
  const y = yearOf(code);
  return CLASSES_BEGIN[code] ?? (n === 1 ? `${y}-08-01` : n === 2 ? `${y + 1}-01-01` : `${y + 1}-06-01`);
}

const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The dates a semester owns: its start through the day before the next one starts (finals and the break included). */
export function termWindow(code: string): { from: string; to: string } {
  return { from: termStart(code), to: dayBefore(termStart(nextSemester(code))) };
}

/**
 * The teaching semester on a date (YYYY-MM-DD): the latest term whose start is on or before it, so a
 * term stays current through the break after its finals. Also the semester a dated class row
 * belongs to.
 */
export function teachingSemester(date = bangkokToday()): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const byMonth = m >= 8 ? semesterCode(1, y) : m <= 5 ? semesterCode(2, y - 1) : semesterCode(3, y - 1);
  // Known class-begin dates move a boundary by days, never by a whole term.
  if (termStart(byMonth) > date) return previousSemester(byMonth);
  const next = nextSemester(byMonth);
  return termStart(next) <= date ? next : byMonth;
}

/** The registration-target semester on a date: the first term that has not begun. */
export const registrationSemester = (date = bangkokToday()): string => nextSemester(teachingSemester(date));

/**
 * Term n of year Y as written on a page, repaired: B.E. years (2567 → 2024) and the portal's
 * `Final Exam12/2024` typo (n > 3 → n % 10). Null when n is still not 1–3.
 */
export function semesterFrom(n: number, year: number): Semester | null {
  const term = n > 3 ? n % 10 : n;
  if (term < 1 || term > 3) return null;
  return semester(semesterCode(term, year >= 2400 ? year - 543 : year));
}

const TEXT_FORMATS: [RegExp, (m: RegExpExecArray) => Semester | null][] = [
  // `1/2026`, `Semester 1/2026`, `ภาคการศึกษาที่ 1/2567`, `Final Exam12/2024`
  [/(?<!\d)(\d{1,2})\s*\/\s*(\d{4})(?!\d)/, (m) => semesterFrom(Number(m[1]), Number(m[2]))],
  // GradeView `2026 1st Semester`, `2025 Summer`
  [/\b(\d{4})\s+(1st|2nd|summer)\b/i, (m) => semesterFrom({ "1st": 1, "2nd": 2, summer: 3 }[m[2].toLowerCase()]!, Number(m[1]))],
  // Moodle category `1 of 2026 - ICT - 2nd`, `Semester 2 of 2026`
  [/\b([1-3]) of (\d{4})\b/i, (m) => semesterFrom(Number(m[1]), Number(m[2]))],
  // Moodle shortname / group event `691_ITCS216`, `[Cancel]-691_ITCS216`
  [/(?<!\d)(\d{2}[1-3])_/, (m) => semester(m[1])],
  // www file prefix `69-1_ICT_Class-Schedule…`
  [/(?<![\d-])(\d{2})-([1-3])(?!\d)/, (m) => semester(`${m[1]}${m[2]}`)],
];

/** The first semester written in a text, in any of the formats the apps use (a bare 3-digit code is not, as it is ambiguous). */
export function semesterFromText(text: string): Semester | null {
  for (const [re, make] of TEXT_FORMATS) {
    const m = re.exec(text);
    const s = m && make(m);
    if (s) return s;
  }
  return null;
}

/** A word in any letter case, as a pattern (JSON Schema patterns have no `i` flag): `next` → `[nN][eE][xX][tT]`. */
const anyCase = (word: string) => word.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);

const SPEC = String.raw`${anyCase("current")}|${anyCase("next")}|[123]\s*/\s*\d{4}|\d{2}[123]`;

/**
 * The JSON Schema of every semester argument; `parseSemester` accepts every value it allows. `all`
 * adds the value "all"; `note` adds what the operation does with it.
 */
export function semesterInput(opts: { all?: boolean; note?: string } = {}) {
  return {
    type: "string",
    pattern: String.raw`^\s*(${opts.all ? `${anyCase("all")}|` : ""}${SPEC})\s*$`,
    description:
      'Use "current" (the teaching semester: the latest one whose classes have begun, through the break after it), ' +
      '"next" (the one after it, normally the registration target), "1/2026" (term/academic year, 3 = summer; B.E. years such as 1/2569 too) ' +
      'or a code such as "691"' +
      (opts.all ? ', or "all"' : "") +
      (opts.note ? `. ${opts.note}` : ""),
  } as const;
}

/**
 * `"current"` | `"next"` | `"n/YYYY"` (Gregorian or B.E.) | `"YYn"` → code. "current" is `teaching`
 * when a service knows it (e.g. MyCourses' newest prefix), else the teaching semester of `today`;
 * "next" is the one after it.
 */
export function parseSemester(spec: string, opts: { today?: string; teaching?: string | null } = {}): string {
  const v = spec.trim().toLowerCase();
  if (v === "current" || v === "next") {
    const current = opts.teaching ?? teachingSemester(opts.today);
    return v === "current" ? current : nextSemester(current);
  }
  const m = /^([123])\s*\/\s*(\d{4})$/.exec(v);
  if (m) return semesterFrom(Number(m[1]), Number(m[2]))!.code;
  if (/^\d{2}[123]$/.test(v)) return v;
  throw new Error(`Unknown semester "${spec}": use "current", "next", "1/2026" or a code such as 691.`);
}

/**
 * Resolve a semester argument against the semesters a page lists (e-Registration, e-Payment):
 * "current" = the newest listed one not after the teaching semester, "next" = the first listed after
 * it (e-Registration lists the registration target this way).
 */
export function pickListed(spec: string, listed: Semester[], today = bangkokToday()): Semester {
  const code = teachingSemester(today);
  const teaching = ordinal(code);
  const v = spec.trim().toLowerCase();
  const found =
    v === "current"
      ? listed.filter((s) => ordinal(s.code) <= teaching).sort((a, b) => ordinal(b.code) - ordinal(a.code))[0]
      : v === "next"
        ? listed.filter((s) => ordinal(s.code) > teaching).sort((a, b) => ordinal(a.code) - ordinal(b.code))[0]
        : listed.find((s) => s.code === parseSemester(v));
  if (!found) {
    const available = listed.map((s) => `${s.label} (${s.code})`).join(", ") || "none";
    throw new Error(`No "${spec}" semester on this page (teaching semester ${semesterLabel(code)}). Listed: ${available}.`);
  }
  return found;
}
