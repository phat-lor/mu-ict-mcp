import { readFileSync } from "node:fs";
import type { Element } from "domhandler";
import { findAll, findOne, textContent } from "domutils";
import { Parser, parseDocument } from "htmlparser2";
import { z } from "zod";
import { clean } from "../html.ts";
import { facultyCalendar } from "./faculty-calendar.ts";
import type { Operation } from "../types.ts";

// Public (no sign-in) operations: the faculty WordPress sites (www.ict, EN and TH installs),
// news.ict and ICT-RIS.

const WWW = "https://www.ict.mahidol.ac.th";
const NEWS = "https://news.ict.mahidol.ac.th";
const RIS = "https://www3.ict.mahidol.ac.th/ris/AcaStffPublication.aspx";


// --- HTTP: one www request per second, short-lived bounded cache ---------------------------

/** A burst once locked www out at its CDN (Akamai) for ~10 minutes; one request a second, sequentially, was safe. */
const WWW_GAP_MS = 1000;
const WWW_BACKOFF_MS = 10 * 60_000;
/** Listings (events, internships, search) change; keep answers 15 minutes and at most 100 URLs. */
const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX = 100;

type Fetched = { body: string; total: number | null };

/** Says truthfully what is asking (never a browser's identity); resolves from src/ and dist/ alike. */
const USER_AGENT = `mu-ict-mcp/${JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version}`;

const responses = new Map<string, { at: number; p: Promise<Fetched> }>();
let wwwQueue: Promise<unknown> = Promise.resolve();
let lastWww = 0;
let www403 = 0;
let wwwBlockedUntil = 0;

/** GET a public URL, cached for 15 minutes (failures are not cached). Requests to www are serialised one second apart. */
export function publicGet(url: string): Promise<Fetched> {
  const hit = responses.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.p;
  responses.delete(url);
  if (responses.size >= CACHE_MAX) responses.delete(responses.keys().next().value!);
  const p = new URL(url).host === "www.ict.mahidol.ac.th" ? throttled(url) : get(url);
  const entry = { at: Date.now(), p };
  responses.set(url, entry);
  p.catch(() => responses.get(url) === entry && responses.delete(url));
  return p;
}

/** www's Akamai CDN refuses non-browser clients on many networks, not only bursts; this server does not disguise itself as a browser. */
const WWW_BLOCKED_HINT =
  "The faculty website blocks non-browser clients on many networks, so retrying may not help. Give the user the page link to open in a browser; news.ict (public.search with site \"news\") and ICT-RIS (public.lecturer) are not blocked.";

function throttled(url: string): Promise<Fetched> {
  const run = wwwQueue.then(async () => {
    if (Date.now() < wwwBlockedUntil) {
      throw new Error(`www.ict.mahidol.ac.th refused two requests in a row (HTTP 403 from its CDN); not asking again for 10 minutes. ${WWW_BLOCKED_HINT}`);
    }
    const wait = lastWww + WWW_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await get(url);
    } finally {
      lastWww = Date.now();
    }
  });
  wwwQueue = run.catch(() => { });
  return run;
}

async function get(url: string): Promise<Fetched> {
  const host = new URL(url).host;
  let res: Response;
  let body: string;
  try {
    res = await fetch(url, {
      redirect: "manual",
      headers: { accept: "application/json, text/html", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(30_000),
    });
    body = await res.text(); // the timeout covers the body too
  } catch (e) {
    throw new Error(`${host} did not answer (${(e as Error).name === "TimeoutError" ? "timed out after 30 s" : (e as Error).message}).`);
  }
  if (host === "www.ict.mahidol.ac.th") {
    www403 = res.status === 403 ? www403 + 1 : 0;
    if (www403 >= 2) wwwBlockedUntil = Date.now() + WWW_BACKOFF_MS;
  }
  if (res.status === 403) {
    throw new Error(`${host} refused the request (HTTP 403, its CDN or firewall).${host === "www.ict.mahidol.ac.th" ? ` ${WWW_BLOCKED_HINT} Page: ${url}` : " Try again in about 10 minutes."}`);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`${host} redirected (HTTP ${res.status}) instead of answering; the page may have moved.`);
  if (res.status >= 400) {
    let wpMessage: string | undefined;
    try {
      wpMessage = /^\s*\{/.test(body) ? (JSON.parse(body) as { message?: string }).message : undefined;
    } catch {
      // Not WordPress's JSON error (e.g. a PHP notice): the status alone.
    }
    throw new Error(`${host} answered HTTP ${res.status}${wpMessage ? `: ${wpMessage}` : ""}.`);
  }
  const total = res.headers.get("x-wp-total");
  return { body, total: total === null ? null : Number(total) };
}

/** WordPress JSON. The news TH install prefixes a PHP notice, so parse from the first bracket. */
async function wpJson<T>(url: string): Promise<{ data: T; total: number | null }> {
  const { body, total } = await publicGet(url);
  const start = body.search(/[[{]/);
  try {
    return { data: JSON.parse(start > 0 ? body.slice(start) : body) as T, total };
  } catch {
    throw new Error(`${new URL(url).host} did not answer with JSON (got ${body.length} bytes of something else).`);
  }
}

// --- HTML helpers -------------------------------------------------------------------------

/** WPBakery and theme shortcodes left in REST content: `[vc_row …]`, `[/vc_column_text]`, `[eltdf_button …]`. */
const SHORTCODE = /\[\/?[a-z][a-z0-9_]*(?:\s[^\]]*)?\]/g;

/** Text of an HTML fragment, entities decoded, whitespace collapsed. */
export const plain = (html: string) => clean(textContent(parseDocument(html.replace(SHORTCODE, " "), { decodeEntities: true })));
const cellText = (e: Element) =>
  textContent(e)
    .split("\n")
    .map(clean)
    .filter(Boolean)
    .join("\n");
const rowsOf = (table: Element) => findAll((e) => e.name === "tr", [table]);
const cellsOf = (row: Element) => row.children.filter((c): c is Element => c.type === "tag" && (c.name === "td" || c.name === "th"));

// --- public.staff ---------------------------------------------------------------------------

/** Staff directory pages (same ids on /en and /th). 9054 (Ph.D. students, personal addresses) is deliberately absent. */
const GROUPS = {
  cs: 6549,
  board: 6420,
  "dean-office": 8331,
  "academic-administration": 8583,
  "technology-support": 8609,
  "research-center": 8636,
  english: 8642,
} as const;
type GroupKey = keyof typeof GROUPS;

const Person = z.object({
  name: z.string().describe("Name without the academic or courtesy prefix"),
  prefix: z.string().nullable().describe("e.g. Asst. Prof. Dr., Lect., Mrs., ผศ. ดร."),
  role: z.string().nullable().describe("Administrative role line, e.g. Head of …, Deputy Dean for …"),
  position: z.string().nullable().describe("Rank or job title (Position: / ตำแหน่ง:)"),
  email: z.string().nullable(),
  phoneExt: z.string().nullable().describe("4-digit or shorter internal extension (support staff only)"),
  group: z.string().describe("Directory page title"),
  groupKey: z.string(),
  unit: z.string().nullable().describe("Nearest section heading above the entry on the page"),
  profileUrl: z.string().nullable().describe("Lecturer page (Computer Science group only)"),
  risName: z.string().nullable().describe("ICT-RIS name for public.lecturer (Computer Science group only)"),
});
type Person = z.infer<typeof Person>;
const StaffOutput = z.object({
  lang: z.enum(["en", "th"]),
  groups: z.array(z.object({ key: z.string(), id: z.number().int(), title: z.string(), modified: z.string(), entries: z.number().int() })),
  people: z.array(Person),
  emailGuess: z
    .object({ email: z.string(), verified: z.literal(false) })
    .nullable()
    .describe("Only when a name search found nobody: the usual first.<3 letters of surname>@mahidol.ac.th pattern, unverified"),
});
type StaffOutput = z.infer<typeof StaffOutput>;

type WpPage = { id: number; modified: string; link: string; title: { rendered: string }; content: { rendered: string } };

const PREFIX =
  /^(?:Emeritus|Global Talent|Professor|Prof\.|Assoc\. ?Prof\.|Asst\. ?Prof\.|Lect\.|Dr\.|Mr\.|Mrs\.|Miss|Ms\.|Aj\.|ศาสตราจารย์|รศ\.|ผศ\.|อาจารย์|ดร\.|นางสาว|นาย|นาง)\s*/;

export function splitPrefix(full: string): { prefix: string | null; name: string } {
  let rest = clean(full);
  const parts: string[] = [];
  for (let m = PREFIX.exec(rest); m && m[0].trim(); m = PREFIX.exec(rest)) {
    parts.push(m[0].trim());
    rest = rest.slice(m[0].length);
  }
  return { prefix: parts.length ? parts.join(" ") : null, name: rest };
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

/**
 * People on one directory page, in document order. Each entry runs from an <h4> (the name) to the next
 * <h4> or section heading; the email's "@" is an atsign.png image, read here as "@". Text is split into
 * lines at block elements and <br>; a line that is wholly <strong> and has no colon is the role.
 */
export function parseStaffPage(page: WpPage, groupKey: string): Person[] {
  type Line = { text: string; allStrong: boolean };
  type Entry = { name: string; href: string | null; unit: string | null; lines: Line[] };
  const entries: Entry[] = [];
  let entry: Entry | undefined;
  let unit: string | null = null;
  let heading: { level: string; text: string } | undefined;
  let inName = false;
  let strong = 0;
  let line: Line = { text: "", allStrong: true };
  const breakLine = () => {
    if (entry && line.text.trim()) entry.lines.push({ text: clean(line.text), allStrong: line.allStrong });
    line = { text: "", allStrong: true };
  };
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name === "h4") {
          breakLine();
          entry = { name: "", href: null, unit, lines: [] };
          entries.push(entry);
          inName = true;
        } else if (/^h[1-3]$/.test(name)) {
          breakLine();
          entry = undefined;
          heading = { level: name, text: "" };
        } else if (name === "a" && inName && entry && !entry.href) entry.href = attrs.href ?? null;
        else if (name === "img" && /atsign/.test(attrs.src ?? "")) line.text += "@";
        else if (name === "strong" || name === "b") strong++;
        else if (name === "br" || /^(p|div|li|tr|section)$/.test(name)) breakLine();
      },
      onclosetag(name) {
        if (name === "h4") inName = false;
        else if (heading && name === heading.level) {
          unit = clean(heading.text) || unit;
          heading = undefined;
        } else if (name === "strong" || name === "b") strong--;
        else if (/^(p|div|li|tr|section)$/.test(name)) breakLine();
      },
      ontext(text) {
        if (heading) heading.text += text;
        else if (inName && entry) entry.name += text;
        else {
          line.text += text;
          if (text.trim() && strong === 0) line.allStrong = false;
        }
      },
    },
    { decodeEntities: true },
  );
  // Shortcodes end a line: the TH pages run "mahidol.ac.th[/vc_column_text]…" together.
  parser.end(page.content.rendered.replace(SHORTCODE, "<br>"));
  breakLine();

  const group = plain(page.title.rendered);
  const people: Person[] = [];
  for (const e of entries) {
    const position = e.lines.map((l) => /^(?:Position|ตำแหน่ง)\s*:\s*(.+)$/i.exec(l.text)?.[1]).find(Boolean) ?? null;
    const email = e.lines.map((l) => EMAIL.exec(l.text)?.[0]).find(Boolean) ?? null;
    if (!email && !position) continue; // a heading-styled h4 that is not a person
    const { prefix, name } = splitPrefix(e.name);
    people.push({
      name,
      prefix,
      role: e.lines.find((l) => l.allStrong && !l.text.includes(":"))?.text ?? null,
      position: position ? clean(position) : null,
      email,
      phoneExt: e.lines.map((l) => /(?:Phone|โทร)[^:]*:\s*(\d[\d ,-]*)/i.exec(l.text)?.[1]?.trim()).find(Boolean) ?? null,
      group,
      groupKey,
      unit: e.unit,
      profileUrl: e.href,
      risName: null,
    });
  }
  return people;
}

/** Lecturer child pages hold base64(URL-encoded `<iframe src="…/ris/AcaStffPublication.aspx?name=First_Last">`). */
export function risNames(children: Pick<WpPage, "link" | "content">[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of children) {
    const blob = plain(c.content.rendered).replace(/\s/g, "");
    let html: string;
    try {
      html = decodeURIComponent(Buffer.from(blob, "base64").toString("latin1"));
    } catch {
      continue;
    }
    const m = /AcaStffPublication\.aspx\?name=([^"&\s]+)/.exec(html);
    if (m) out.set(pageKey(c.link), decodeURIComponent(m[1]));
  }
  return out;
}

const pageKey = (url: string) => url.toLowerCase().replace(/\/+$/, "");

/** Lower-cased name tokens, punctuation dropped; surnames with hyphens split into parts. */
const tokens = (s: string) =>
  splitPrefix(s)
    .name.toLowerCase()
    .normalize("NFC")
    .replace(/[.,()]/g, " ")
    .split(/[\s_-]+/)
    .filter(Boolean);

/** Every query token starts some token of the name, or the query is (the start of) the email address. */
export function matchesName(p: Person, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (p.email && q.length >= 3 && p.email.toLowerCase().startsWith(q)) return true;
  const qt = tokens(query);
  const nt = tokens(p.name);
  return qt.length > 0 && qt.every((t) => nt.some((n) => n.startsWith(t)));
}

export function staffResult(lang: "en" | "th", pages: { key: GroupKey; page: WpPage }[], ris: Map<string, string>, name?: string): StaffOutput {
  const groups: StaffOutput["groups"] = [];
  let people: Person[] = [];
  for (const { key, page } of pages) {
    const found = parseStaffPage(page, key);
    for (const p of found) p.risName = p.profileUrl ? (ris.get(pageKey(p.profileUrl)) ?? null) : null;
    groups.push({ key, id: page.id, title: plain(page.title.rendered), modified: page.modified, entries: found.length });
    people.push(...found);
  }
  if (name) people = people.filter((p) => matchesName(p, name));
  const qt = name ? tokens(name) : [];
  const guessable = name && people.length === 0 && qt.length >= 2 && qt.every((t) => /^[a-z]+$/.test(t));
  return {
    lang,
    groups,
    people,
    emailGuess: guessable ? { email: `${qt[0]}.${qt.at(-1)!.slice(0, 3)}@mahidol.ac.th`, verified: false } : null,
  };
}

const staff: Operation<{ name?: string; group?: GroupKey; lang: "en" | "th" }> = {
  id: "public.staff",
  platform: "public",
  service: null,
  title: "Staff directory: lecturer and staff emails, roles, offices",
  summary: "Who is this lecturer or staff member, and what is their email, role, position, office unit or phone extension?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      name: {
        type: "string",
        minLength: 2,
        description:
          'Name to look for, with or without prefix ("Lect. Dr. …", "Asst. Prof. …"): first name, surname or both; or the start of an email address. Omit to list everyone in the chosen group(s).',
      },
      group: {
        type: "string",
        enum: Object.keys(GROUPS),
        description:
          "One directory page: cs (Computer Science Academic Group = all lecturers, page 6549), board (Dean and deputies, 6420), dean-office (8331), academic-administration (registrar/education services, 8583), technology-support (8609), research-center (8636), english (English instructors, 8642). Omit for all seven.",
      },
      lang: { type: "string", enum: ["en", "th"], default: "en", description: "Which site install to read: en gives English names, th gives Thai names" },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(StaffOutput),
  docs: `The public staff directory of the faculty website (\`www.ict.mahidol.ac.th/{en|th}/people/…\`, WordPress pages read through the REST API). Each directory page lists people as headings followed by role, position, phone extension and email.

**Returns** \`people\` (each with \`name\` without prefix, \`prefix\`, \`role\`, \`position\`, \`email\`, \`phoneExt\`, \`group\`, \`unit\` = the section heading above them, and for Computer Science lecturers \`profileUrl\` and \`risName\`), \`groups\` read (page id, title, last-modified date, entry count), and \`emailGuess\` when a name search found nobody.

**Reading it**

- Lecturers are all in \`cs\`; administrators (Dean, Deputy Deans) in \`board\`; the registrar-type services (Education Information Unit, academic services) in \`academic-administration\`. A person can appear in more than one group (a lecturer who is also a Deputy Dean).
- Only support staff have phone extensions; no page lists office rooms.
- The email "@" is an image on the site; it is rebuilt here. A few entries have no email (\`null\`).
- Schedules and Subject Selection show instructors as \`Lect. <name>\` whatever their rank: search by the name without the prefix. Lecturers from other Mahidol faculties (some general-education courses) are not in this directory.
- \`emailGuess\` follows the faculty pattern (first name + "." + first 3 letters of the surname) and is **unverified**: say so if you use it.
- English and Thai pages list the same people in a different order; to pair English and Thai names, match on \`email\`. \`public.lecturer\` gives both names for one lecturer.
- The Ph.D. student page is deliberately not read.
- The first call reads up to 8 pages one second apart (the site's CDN locks out bursts); results are cached for 15 minutes.

**Related:** \`public.lecturer\` (Thai and English name, email and publications of a lecturer, by \`risName\`).

**Example:** \`{"name": "Somchai"}\` (first name, surname or both), \`{"group": "academic-administration"}\`.`,
  examples: [{ group: "academic-administration", lang: "en" }, { name: "Somchai", lang: "en" }],
  async run(_ctx, { name, group, lang }) {
    const keys = group ? [group] : (Object.keys(GROUPS) as GroupKey[]);
    const pages: { key: GroupKey; page: WpPage }[] = [];
    for (const key of keys) {
      const url = `${WWW}/${lang}/wp-json/wp/v2/pages/${GROUPS[key]}?_fields=id,slug,modified,link,title,content`;
      pages.push({ key, page: (await wpJson<WpPage>(url)).data });
    }
    const ris = keys.includes("cs")
      ? risNames((await wpJson<WpPage[]>(`${WWW}/${lang}/wp-json/wp/v2/pages?parent=${GROUPS.cs}&per_page=100&_fields=id,link,content`)).data)
      : new Map<string, string>();
    return staffResult(lang, pages, ris, name);
  },
  text: (out: StaffOutput) =>
    [
      ...out.people.map((p) =>
        [`${p.prefix ? `${p.prefix} ` : ""}${p.name}`, p.role, p.position, p.email ?? "(no email)", p.phoneExt && `ext. ${p.phoneExt}`, p.unit ? `${p.group} / ${p.unit}` : p.group]
          .filter(Boolean)
          .join(" | "),
      ),
      ...(out.people.length ? [] : ["Nobody found."]),
      ...(out.emailGuess ? [`Unverified guess from the usual pattern: ${out.emailGuess.email}`] : []),
    ].join("\n"),
};

// --- public.lecturer (ICT-RIS) -------------------------------------------------------------

const Publication = z.object({
  type: z.enum(["journal", "conference"]).nullable().describe("From the [J] / [C] prefix"),
  authors: z.string(),
  title: z.string(),
  venue: z.string().describe("Journal or conference, volume, year as RIS prints it"),
});
const LecturerOutput = z.object({
  found: z.boolean(),
  risName: z.string(),
  nameTh: z.string().nullable(),
  nameEn: z.string().nullable(),
  email: z.string().nullable(),
  publicationCount: z.number().int().nullable().describe("Total RIS lists for this person"),
  publications: z.array(Publication).describe("The first page of the list only (newest first, as RIS orders it)"),
  url: z.string(),
});
type LecturerOutput = z.infer<typeof LecturerOutput>;

/** `Lect. Dr. Somchai Example` or `somchai_example` → `Somchai_Example`-style RIS name (RIS ignores case). */
export function risName(name: string): string {
  return splitPrefix(name.replace(/_/g, " ")).name.split(/\s+/).filter(Boolean).join("_");
}

/** ICT-RIS AcaStffPublication.aspx, read by element id. An unknown name is a 200 page with empty labels. */
export function parseRisPage(html: string, name: string, url: string): LecturerOutput {
  const doc = parseDocument(html, { decodeEntities: true });
  const byId = (id: string) => findOne((e) => e.attribs.id === id, doc.children);
  const text = (id: string) => {
    const e = byId(id);
    return e ? clean(textContent(e)) || null : null;
  };
  if (!byId("labAuthorNameEN") && !byId("gdvPubList")) {
    throw new Error("ICT-RIS answered with a page that is not the staff publication page (its layout may have changed).");
  }
  const publications: LecturerOutput["publications"] = [];
  for (let i = 0; byId(`gdvPubList_labPubTitle_${i}`); i++) {
    const parts = [text(`gdvPubList_labAuthors_${i}`) ?? "", text(`gdvPubList_labPubTitle_${i}`) ?? "", text(`gdvPubList_labPub_${i}`) ?? ""];
    const tag = parts.map((p) => /^\[([JC])\]\s*/.exec(p)).find(Boolean);
    const [authors, title, venue] = parts.map((p) => p.replace(/^\[[JC]\]\s*/, ""));
    publications.push({ type: tag ? (tag[1] === "J" ? "journal" : "conference") : null, authors, title, venue });
  }
  const nameEn = text("labAuthorNameEN")?.replace(/^\((.*)\)$/, "$1").trim() || null;
  const nameTh = text("labAuthorNameTH");
  const email = text("labAuthorEmail");
  const count = /(\d+)/.exec(text("labPubCount") ?? "");
  return {
    found: Boolean(nameEn || nameTh || email),
    risName: name,
    nameTh,
    nameEn,
    email,
    publicationCount: count ? Number(count[1]) : null,
    publications,
    url,
  };
}

const lecturer: Operation<{ name: string }> = {
  id: "public.lecturer",
  platform: "public",
  service: null,
  title: "Lecturer profile and publications (ICT-RIS)",
  summary: "What are this lecturer's Thai and English names and research publications (ICT-RIS)?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      name: {
        type: "string",
        minLength: 3,
        description:
          'RIS name such as "Somchai_Example" (the risName from public.staff), or the English full name "Somchai Example" (prefixes are dropped). Case does not matter.',
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
  output: z.toJSONSchema(LecturerOutput),
  docs: `The public ICT-RIS staff publication page (\`www3.ict.mahidol.ac.th/ris/AcaStffPublication.aspx?name=First_Last\`), the page the faculty website embeds for each Computer Science lecturer.

**Returns** \`nameTh\` (Thai name with Thai prefix), \`nameEn\`, \`email\` (plain text here, no image tricks), \`publicationCount\` (RIS's total) and \`publications\` (first page of the list: type journal/conference, authors, title, venue).

**Reading it**

- \`found: false\` means RIS has no one by that name (it answers an empty page, not an error). The RIS name is usually First_Last as on the website, but not always (middle names, shortened surnames): take \`risName\` from \`public.staff\` with \`group: "cs"\` instead of guessing.
- \`publications\` is only the first page; \`publicationCount\` is the full total.
- Only lecturers of the Computer Science Academic Group have RIS pages; support staff do not.
- RIS (www3) may not answer outside the Mahidol network: during development it timed out from an outside connection. A timeout is reported as an error, not as "not found".
- Results are cached for 15 minutes.

**Related:** \`public.staff\` (directory, roles, every staff email).

**Example:** \`{"name": "Somchai_Example"}\`.`,
  examples: [{ name: "Somchai_Example" }],
  async run(_ctx, { name }) {
    const rn = risName(name);
    if (!rn) throw new Error("Give a lecturer name such as First_Last.");
    const url = `${RIS}?name=${encodeURIComponent(rn)}`;
    const { body } = await publicGet(url);
    return parseRisPage(body, rn, url);
  },
  text: (o: LecturerOutput) =>
    o.found
      ? [
        [o.nameEn, o.nameTh, o.email].filter(Boolean).join(" | "),
        `${o.publicationCount ?? o.publications.length} publications; first ${o.publications.length}:`,
        ...o.publications.map((p) => `- ${p.type ? `[${p.type}] ` : ""}${p.title}. ${p.venue}`),
      ].join("\n")
      : `ICT-RIS has no staff page for "${o.risName}". Use public.staff to find the exact risName.`,
};

// --- public.study_plan ------------------------------------------------------------------------

const PlanRow = z.object({
  year: z.number().int().nullable().describe("Year of study, 1–4"),
  semester: z.number().int().nullable().describe("1 or 2 (3 = summer, if ever listed)"),
  code: z.string().nullable().describe("Course code without space, e.g. ITCS214; null for placeholder rows"),
  name: z.string(),
  lectureCredits: z.number().nullable(),
  labCredits: z.number().nullable(),
  credits: z.number().nullable().describe("Lecture + lab, or the placeholder row's total"),
  prerequisites: z.array(z.string()).describe("Course codes without space"),
  placeholder: z.boolean().describe('A slot, not a course: "General Education Courses", "Free Elective course", "Capstone courses", "ITCS XXX" specialization electives'),
});
type PlanRow = z.infer<typeof PlanRow>;
const StudyPlanOutput = z.object({
  curriculum: z.string(),
  pageId: z.number().int(),
  modified: z.string(),
  url: z.string(),
  rows: z.array(PlanRow),
});
export type StudyPlanOutput = z.infer<typeof StudyPlanOutput>;

const CODE = /[A-Z]{4} ?\d{3}/g;
const ordinal = (s: string) => {
  const m = /\d/.exec(s);
  return m ? Number(m[0]) : null;
};
const credit = (s: string) => (/^\d+(\.\d+)?$/.test(s) ? Number(s) : null);

/**
 * The study-plan table of a curriculum page: the table with the most course rows. Rows by cell count:
 * 1 = semester header ("The 1st Semester"; empty between years), 6 = course (year | code | name | lect. | lab | prerequisites),
 * 5 = placeholder slot (year | code-or-blank | name | credits | –); anything else is a column header.
 */
export function parseStudyPlan(html: string): PlanRow[] {
  const doc = parseDocument(html, { decodeEntities: true });
  const isCourseRow = (r: Element) => {
    const c = cellsOf(r);
    return c.length === 6 && /^[A-Z]{4} ?\d{3}$/.test(clean(textContent(c[1])));
  };
  const table = findAll((e) => e.name === "table", doc.children)
    .map((t) => ({ t, n: rowsOf(t).filter(isCourseRow).length }))
    .sort((a, b) => b.n - a.n)[0];
  if (!table || table.n === 0) throw new Error("The curriculum page has no study-plan table (its layout may have changed).");
  const rows: PlanRow[] = [];
  let year: number | null = null;
  let semester: number | null = null;
  for (const r of rowsOf(table.t)) {
    const cells = cellsOf(r).map((c) => clean(textContent(c)));
    if (cells.length === 1) {
      if (cells[0]) semester = ordinal(cells[0]);
      continue;
    }
    if (cells.length !== 5 && cells.length !== 6) continue;
    if (cells[0]) year = ordinal(cells[0]) ?? year;
    const code = /^[A-Z]{4} ?\d{3}$/.test(cells[1]) ? cells[1].replace(" ", "") : null;
    if (cells.length === 6 && code) {
      const lectureCredits = credit(cells[3]);
      const labCredits = credit(cells[4]);
      rows.push({
        year,
        semester,
        code,
        name: cells[2],
        lectureCredits,
        labCredits,
        credits: lectureCredits === null && labCredits === null ? null : (lectureCredits ?? 0) + (labCredits ?? 0),
        prerequisites: (cells[5].match(CODE) ?? []).map((c) => c.replace(" ", "")),
        placeholder: false,
      });
    } else if (cells.length === 5 && cells[2]) {
      rows.push({ year, semester, code: null, name: cells[2], lectureCredits: null, labCredits: null, credits: credit(cells[3]), prerequisites: [], placeholder: true });
    }
  }
  return rows;
}

export async function loadStudyPlan(lang: "en" | "th"): Promise<StudyPlanOutput> {
  const { data } = await wpJson<WpPage>(`${WWW}/${lang}/wp-json/wp/v2/pages/4981?_fields=id,modified,link,title,content`);
  const rows = parseStudyPlan(data.content.rendered);
  return { curriculum: "B.Sc. ICT, B.E. 2566 (2023), ID66 onward", pageId: data.id, modified: data.modified, url: data.link, rows };
}

const studyPlan: Operation<{ lang: "en" | "th"; year?: number; term?: number; course?: string }> = {
  id: "public.study_plan",
  platform: "public",
  service: null,
  title: "ICT curriculum study plan and prerequisites",
  summary: "Which courses does the ICT curriculum plan for each year and semester, and what are their prerequisites?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      lang: { type: "string", enum: ["en", "th"], default: "en", description: "Course names in English or Thai" },
      year: { type: "integer", minimum: 1, maximum: 4, description: "Only this year of study" },
      term: {
        type: "integer",
        minimum: 1,
        maximum: 3,
        description: "Only this term of each plan year (1 or 2; the rows' `semester`). A plan position, not a calendar semester such as \"current\"",
      },
      course: {
        type: "string",
        pattern: "^[A-Za-z]{4} ?\\d{3}$",
        description: 'Only this course and the courses that list it as a prerequisite, e.g. "ITCS214"',
      },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(StudyPlanOutput),
  docs: `The study plan of the current B.Sc. ICT curriculum (B.E. 2566 / 2023, students ID66 onward), from the "Study Plan & Prerequisites" table of the curriculum page (\`/programs/bachelor-of-science-in-ict-revised-program/\`, page 4981).

**Returns** \`rows\` in plan order: \`year\`, \`semester\`, \`code\` (no space, e.g. ITCS214, so it joins with MyCourses and portal codes), \`name\`, \`lectureCredits\` + \`labCredits\` = \`credits\`, \`prerequisites\` (codes), and \`placeholder: true\` for slots that are not a specific course (general education, free electives, capstone, \`ITCS XXX\` specialization electives, with their credit total).

**Reading it**

- This is the recommended plan, not the student's own record: what a student has passed lives in their grade report.
- A prerequisite listed means the course must be passed first. With \`course\`, the result has that course plus the courses that require it (what it unlocks).
- Students admitted before ID66 follow the old B.E. 2561 curriculum (a different page); DST students have a PDF study plan. This operation covers only the ICT B.E. 2566 plan.
- Full course descriptions are only in the curriculum PDF linked from the same page.
- Cached for 15 minutes; one request.

**Related:** \`public.search\` (find other curriculum pages), \`public.staff\` (who teaches).

**Example:** \`{"year": 2}\`, \`{"course": "ITCS214"}\`.`,
  examples: [{ lang: "en", year: 2 }, { lang: "en", course: "ITCS214" }],
  async run(_ctx, { lang, year, term, course }) {
    const plan = await loadStudyPlan(lang);
    let rows = plan.rows;
    if (year) rows = rows.filter((r) => r.year === year);
    if (term) rows = rows.filter((r) => r.semester === term);
    if (course) {
      const code = course.toUpperCase().replace(" ", "");
      rows = rows.filter((r) => r.code === code || r.prerequisites.includes(code));
    }
    return { ...plan, rows };
  },
  text: (o: StudyPlanOutput) =>
    [
      `${o.curriculum} study plan`,
      ...o.rows.map(
        (r) =>
          `Y${r.year ?? "?"} S${r.semester ?? "?"}  ${(r.code ?? "-").padEnd(7)}  ${r.name} (${r.credits ?? "?"} cr)${r.prerequisites.length ? `  prereq: ${r.prerequisites.join(", ")}` : ""}`,
      ),
      ...(o.rows.length ? [] : ["No matching rows."]),
    ].join("\n"),
};

// --- public.internships -----------------------------------------------------------------------

const CATEGORIES = { 97: "abroad", 102: "thailand" } as const;

const InternshipPost = z.object({
  id: z.number().int(),
  title: z.string().describe("Without the [Opening]/[Closed] prefix"),
  status: z.enum(["open", "closed"]).nullable().describe("From the title prefix; null when the title has none"),
  kind: z.enum(["abroad", "thailand"]).nullable(),
  date: z.string().describe("Posted, YYYY-MM-DDTHH:MM:SS Asia/Bangkok"),
  modified: z.string(),
  url: z.string(),
  hosts: z.array(
    z.object({
      name: z.string().describe("First row of the host's table (university/institute)"),
      fields: z.record(z.string(), z.string()).describe("Row label → value, labels as the post writes them"),
      links: z.array(z.string()),
    }),
  ),
  attachments: z.array(z.string()).describe(".pdf/.doc/.docx links in the post"),
});
type InternshipPost = z.infer<typeof InternshipPost>;
const InternshipsOutput = z.object({ total: z.number().int(), posts: z.array(InternshipPost) });
type InternshipsOutput = z.infer<typeof InternshipsOutput>;

type WpPost = { id: number; date: string; modified: string; link: string; title: { rendered: string }; content: { rendered: string }; categories?: number[] };

/** One post: each host institution is a 2-column table (label | value). */
export function parseInternshipPost(p: WpPost): InternshipPost {
  const fullTitle = plain(p.title.rendered);
  const m = /^\[(Opening|Open|Closed)\]\s*/i.exec(fullTitle);
  const doc = parseDocument(p.content.rendered.replace(SHORTCODE, " "), { decodeEntities: true });
  const hosts: InternshipPost["hosts"] = [];
  for (const t of findAll((e) => e.name === "table", doc.children)) {
    const fields: Record<string, string> = {};
    let name = "";
    for (const r of rowsOf(t)) {
      const c = cellsOf(r);
      if (c.length !== 2) continue;
      const label = clean(textContent(c[0])).replace(/\s*:$/, "");
      if (!label) continue;
      const value = cellText(c[1]);
      if (!name) name = value;
      fields[label] = value;
    }
    if (Object.keys(fields).length < 2) continue;
    const links = [...new Set(findAll((e) => e.name === "a" && !!e.attribs.href, [t]).map((a) => a.attribs.href))];
    hosts.push({ name, fields, links });
  }
  const attachments = [
    ...new Set(findAll((e) => e.name === "a" && /\.(pdf|docx?)(\?|$)/i.test(e.attribs.href ?? ""), doc.children).map((a) => a.attribs.href)),
  ];
  const kind = (p.categories ?? []).map((c) => CATEGORIES[c as keyof typeof CATEGORIES]).find(Boolean) ?? null;
  return {
    id: p.id,
    title: m ? fullTitle.slice(m[0].length) : fullTitle,
    status: m ? (/^closed$/i.test(m[1]) ? "closed" : "open") : null,
    kind,
    date: p.date,
    modified: p.modified,
    url: p.link,
    hosts,
    attachments,
  };
}

export function internshipsResult(posts: WpPost[], args: { kind: "abroad" | "thailand" | "all"; status: "open" | "all"; limit: number }): InternshipsOutput {
  const all = posts
    .map(parseInternshipPost)
    .filter((p) => args.kind === "all" || p.kind === args.kind)
    .filter((p) => args.status === "all" || p.status === "open")
    .sort((a, b) => b.date.localeCompare(a.date));
  return { total: all.length, posts: all.slice(0, args.limit) };
}

const internships: Operation<{ kind: "abroad" | "thailand" | "all"; status: "open" | "all"; limit: number }> = {
  id: "public.internships",
  platform: "public",
  service: null,
  title: "Internship calls (abroad and in Thailand)",
  summary: "Which internship or exchange calls has the faculty posted, are they open, and what are the hosts, eligibility and deadlines?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["abroad", "thailand", "all"], default: "all", description: "abroad = category 97 (Internship/Exchange Abroad), thailand = category 102" },
      status: { type: "string", enum: ["open", "all"], default: "all", description: "open = only posts titled [Opening]" },
      limit: { type: "integer", minimum: 1, maximum: 25, default: 5, description: "Newest posts to return" },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(InternshipsOutput),
  docs: `Internship calls posted on the faculty website (WordPress posts in categories 97 "Internship/Exchange Abroad" and 102 "Internship in Thailand"), newest first.

**Returns** \`total\` matching posts and the newest \`limit\` of them: \`title\`, \`status\` (\`open\` for "[Opening]", \`closed\` for "[Closed]", null if the title has no prefix), \`kind\`, dates, \`url\`, \`hosts\` (one per host institution: \`name\` and \`fields\` with the post's own row labels, such as Country, Internship Period, Eligibility (year of study, CGPA), Number of acceptance, Scholarship, Contact person, Application Period, Interview Date, Document Submission Link) and \`attachments\` (application forms, host brochures).

**Reading it**

- \`status\` comes from the title prefix, which staff update by hand: also check \`Application Period\` against today's date.
- Field labels are copied as written, typos included ("University/ Instititute", "Result Anouncement Date"); older posts use slightly different labels.
- Submission links (bit.ly → Google Forms) and \`.doc\` forms are for the student to open; never submit anything for them.
- The Thailand category has very few posts: the in-Thailand internship form is a PDF linked from the internship page, and company internships are also announced in the MyCourses "ICT Internship Opportunities" space.
- Cached for 15 minutes; one request.

**Related:** \`public.search\` (other student pages), \`public.events\`.

**Example:** \`{"status": "open"}\`.`,
  examples: [{ kind: "all", status: "open", limit: 5 }],
  async run(_ctx, args) {
    const { data } = await wpJson<WpPost[]>(`${WWW}/en/wp-json/wp/v2/posts?categories=97,102&per_page=100&_fields=id,date,modified,link,title,content,categories`);
    return internshipsResult(data, args);
  },
  text: (o: InternshipsOutput) =>
    [
      `${o.total} matching post(s)`,
      ...o.posts.map(
        (p) =>
          `\n[${p.status ?? "?"}] ${p.title} (${p.date.slice(0, 10)}) ${p.url}\n` +
          p.hosts.map((h) => `- ${h.name}: ${Object.entries(h.fields).filter(([k]) => /period|eligib|country/i.test(k)).map(([k, v]) => `${k}: ${v.replace(/\n/g, "; ")}`).join(" | ")}`).join("\n"),
      ),
    ].join("\n"),
};

// --- public.events ----------------------------------------------------------------------------

const Event = z.object({
  id: z.number().int(),
  title: z.string(),
  start: z.string().describe("YYYY-MM-DD HH:MM, Asia/Bangkok"),
  end: z.string().describe("YYYY-MM-DD HH:MM, Asia/Bangkok"),
  allDay: z.boolean(),
  venue: z.string().nullable(),
  categories: z.array(z.string()),
  url: z.string(),
  registrationUrl: z.string().nullable().describe("External registration page, when the event has a register button"),
  summary: z.string().describe("Description text, shortened"),
});
type Event = z.infer<typeof Event>;
const EventsOutput = z.object({ total: z.number().int().describe("All events matching the dates, beyond this page"), events: z.array(Event) });
type EventsOutput = z.infer<typeof EventsOutput>;

type TribeEvent = {
  id: number;
  title: string;
  description: string;
  url: string;
  start_date: string;
  end_date: string;
  all_day: boolean;
  venue: { venue?: string } | [];
  categories: { name: string }[];
};

export function eventsResult(raw: { events: TribeEvent[]; total: number }): EventsOutput {
  return {
    total: raw.total,
    events: raw.events.map((e) => {
      const link = /\blink=(?:&#8221;|&#8243;|&quot;|[”″"])(https?:\/\/[^"”″&\s\]]+)/.exec(e.description);
      const summary = plain(e.description);
      return {
        id: e.id,
        title: plain(e.title),
        start: e.start_date.slice(0, 16),
        end: e.end_date.slice(0, 16),
        allDay: e.all_day,
        venue: !Array.isArray(e.venue) && e.venue.venue ? plain(e.venue.venue) : null,
        categories: e.categories.map((c) => plain(c.name)),
        url: e.url,
        registrationUrl: link ? link[1] : null,
        summary: summary.length > 300 ? `${summary.slice(0, 297)}…` : summary,
      };
    }),
  };
}

const events: Operation<{ from?: string; to?: string; search?: string; limit: number; lang: "en" | "th" }> = {
  id: "public.events",
  platform: "public",
  service: null,
  title: "Faculty events, trainings and seminars",
  summary: "What trainings, seminars and events is the faculty holding, when and where?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Start date YYYY-MM-DD; omit for upcoming events (from today)" },
      to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "End date YYYY-MM-DD" },
      search: { type: "string", minLength: 2, description: "Words in the title or description" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      lang: { type: "string", enum: ["en", "th"], default: "en", description: "Which site install; both list largely the same events" },
    },
    additionalProperties: false,
  },
  output: z.toJSONSchema(EventsOutput),
  docs: `Events from the faculty website's calendar (The Events Calendar, \`/{en|th}/wp-json/tribe/events/v1/events\`), earliest first.

**Returns** \`total\` matching events and up to \`limit\` of them: \`title\`, \`start\`/\`end\` (local Bangkok time, \`YYYY-MM-DD HH:MM\`), \`allDay\`, \`venue\`, \`categories\` (Training, Seminar), \`url\`, \`registrationUrl\` (external sign-up page, if any) and a short \`summary\`.

**Reading it**

- These are mostly public trainings and seminars run by the faculty's academic services (often in Thai, some paid, some held off campus), not class activities. An empty list means no upcoming events are posted.
- Academic dates (exams, registration, holidays) are **not** here: use the academic calendar operations.
- Registration is on an external page for the student to open; never register for them.
- Cached for 15 minutes.

**Related:** \`public.search\`, \`public.internships\`.

**Example:** \`{}\` for upcoming events, \`{"from": "2026-01-01", "to": "2026-12-31"}\`.`,
  examples: [{ limit: 10, lang: "en" }],
  async run(_ctx, { from, to, search, limit, lang }) {
    const q = new URLSearchParams({ per_page: String(limit) });
    if (from) q.set("start_date", from);
    if (to) q.set("end_date", to);
    if (search) q.set("search", search);
    const { data } = await wpJson<{ events?: TribeEvent[]; total?: number }>(`${WWW}/${lang}/wp-json/tribe/events/v1/events?${q}`);
    return eventsResult({ events: data.events ?? [], total: data.total ?? 0 });
  },
  text: (o: EventsOutput) =>
    o.events.length
      ? [`${o.total} event(s)`, ...o.events.map((e) => `${e.start} – ${e.end}  ${e.title}${e.venue ? ` @ ${e.venue}` : ""}\n  ${e.url}`)].join("\n")
      : "No events posted for these dates.",
};

// --- public.search ----------------------------------------------------------------------------

const SearchHit = z.object({ id: z.number().int(), title: z.string(), url: z.string(), subtype: z.string().describe("page or post") });
const SearchOutput = z.object({ total: z.number().int().nullable(), results: z.array(SearchHit) });
type SearchOutput = z.infer<typeof SearchOutput>;

const search: Operation<{ query: string; site: "www" | "news"; lang: "en" | "th"; subtype: "page" | "post" | "any"; limit: number }> = {
  id: "public.search",
  platform: "public",
  service: null,
  title: "Search the faculty website or news",
  summary: "Which public faculty web pages or news articles mention this topic?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 2, description: 'Words to search for, e.g. "class schedule", "scholarship", "handbook"' },
      site: { type: "string", enum: ["www", "news"], default: "www", description: "www = faculty website (programs, student pages, forms); news = news.ict press articles" },
      lang: { type: "string", enum: ["en", "th"], default: "en" },
      subtype: { type: "string", enum: ["page", "post", "any"], default: "any", description: "page = standing pages, post = dated posts" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  output: z.toJSONSchema(SearchOutput),
  docs: `WordPress search (\`/wp-json/wp/v2/search\`) on the faculty website (\`www.ict.mahidol.ac.th/en\` or \`/th\`, separate installs) or the news site (\`news.ict.mahidol.ac.th\`).

**Returns** \`total\` hits (all pages of results) and up to \`limit\` of them: \`id\`, \`title\`, \`url\`, \`subtype\` (\`page\` or \`post\`).

**Reading it**

- Results are links: give the student the \`url\`. Many student pages are mainly lists of PDF links (calendars, class schedules, regulations, handbooks).
- The news site carries press-style news (activities, awards, research), **not** academic announcements: registration, exam and deadline notices are in MyCourses announcement spaces and the portal.
- English and Thai are different sites: a Thai query on \`en\` usually finds nothing.
- Matching is WordPress keyword search (title and content), newest-relevance first; try fewer words if nothing comes back.
- Cached for 15 minutes.

**Related:** \`public.study_plan\`, \`public.staff\`, \`public.internships\`, \`public.events\`.

**Example:** \`{"query": "class schedule"}\`, \`{"query": "scholarship", "site": "news"}\`.`,
  examples: [{ query: "class schedule", site: "www", lang: "en", subtype: "any", limit: 10 }],
  async run(_ctx, { query, site, lang, subtype, limit }) {
    const base = site === "www" ? `${WWW}/${lang}` : lang === "th" ? `${NEWS}/th` : NEWS;
    const q = new URLSearchParams({ search: query, per_page: String(limit), _fields: "id,title,url,subtype" });
    if (subtype !== "any") q.set("subtype", subtype);
    const { data, total } = await wpJson<{ id: number; title: string; url: string; subtype: string }[]>(`${base}/wp-json/wp/v2/search?${q}`);
    return { total, results: data.map((h) => ({ id: h.id, title: plain(h.title), url: h.url, subtype: h.subtype })) };
  },
  text: (o: SearchOutput) => (o.results.length ? o.results.map((h) => `${h.title} (${h.subtype})\n  ${h.url}`).join("\n") : "No results."),
};

export const operations: Operation[] = [staff, lecturer, studyPlan, internships, events, search, facultyCalendar(publicGet)];
