import type { Operation } from "./types.ts";

export type SearchHit = Pick<Operation, "id" | "title" | "summary" | "kind">;

// Student words for the same thing. Each group is searched as one: "marks" finds "grades".
const SYNONYMS = [
  ["grade", "mark", "score", "result", "transcript", "gpa", "gpax"],
  ["coursework", "gradebook", "gradereport"],
  ["timetable", "schedule"],
  ["due", "deadline", "assignment", "homework", "overdue"],
  ["fee", "invoice", "payment", "pay", "paid", "tuition"],
  ["leave", "absence", "sick"],
  ["teach", "taught", "teacher", "lecturer", "instructor", "professor"],
  ["announcement", "news"],
  ["advisor", "adviser"],
  ["slide", "file", "document", "material"],
  ["attendance", "absent", "absence", "present", "miss", "skip"],
  ["graduate", "graduation", "curriculum"],
].map((group) => group.map(stem));

// Thai student words, as Intl.Segmenter splits them, read as the English word they mean.
// Ops docs are English, so an untranslated Thai word only meets the little Thai in docs.
const THAI: Record<string, string> = {
  ตารางเรียน: "timetable",
  ตารางสอบ: "exam",
  สอบ: "exam",
  เกรดเฉลี่ย: "gpa",
  เกรด: "grade",
  ผลการเรียน: "grade",
  คะแนน: "score",
  ค่าเทอม: "fee",
  ค่าธรรมเนียม: "fee",
  ใบแจ้งหนี้: "invoice",
  ใบเสร็จ: "receipt",
  การบ้าน: "homework",
  ส่งงาน: "assignment",
  กำหนดส่ง: "deadline",
  อาจารย์: "lecturer",
  ผู้สอน: "instructor",
  สอน: "teach",
  ประกาศ: "announcement",
  ข่าว: "news",
  เข้าเรียน: "attendance",
  ขาดเรียน: "absent",
  ลาป่วย: "sick leave",
  ลา: "leave",
  ลงทะเบียน: "registration",
  หน่วยกิต: "credit",
  ประเมิน: "evaluation",
  รายวิชา: "course",
  วิชา: "course",
  หลักสูตร: "curriculum",
  ปฏิทิน: "calendar",
  ฝึกงาน: "internship",
  สไลด์: "slides",
  เอกสาร: "files",
  เอกสารประกอบการเรียน: "files",
  งานค้าง: "assignment overdue",
  เช็คชื่อ: "attendance",
  เวลาเรียน: "attendance",
  ยกคลาส: "cancelled class",
  งดสอน: "cancelled class",
  งดเรียน: "cancelled class",
  ชดเชย: "make up class",
  เรียนชดเชย: "make up class",
  ที่ปรึกษา: "advisor",
  อาจารย์ที่ปรึกษา: "advisor",
  คะแนนเก็บ: "coursework grade item",
  สัมมนา: "seminar",
};
const thaiWords = new Intl.Segmenter("th", { granularity: "word" });

const STOP = new Set(
  "a an and are am be can do does for from get have how i in is it me my of on or s the this to was what when where which who with".split(" "),
);

/** Light English stemming: plurals and -ing/-ed, enough that "assignments" meets "assignment". */
export function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !/(ss|us|is|ws)$/.test(word)) return word.slice(0, -1); // keep news, status
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}

/** Thai run → words, longest THAI phrase (up to 3 segments) first. */
function thai(run: string): string[] {
  const w = [...thaiWords.segment(run)].filter((s) => s.isWordLike).map((s) => s.segment);
  const out: string[] = [];
  for (let i = 0; i < w.length; ) {
    const n = [3, 2, 1].find((k) => i + k <= w.length && THAI[w.slice(i, i + k).join("")]);
    out.push(...(n ? THAI[w.slice(i, i + n).join("")].split(" ") : [w[i]]));
    i += n ?? 1;
  }
  return out;
}

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+|[฀-๿]+/g) ?? [])
    .flatMap((run) => (/^[a-z0-9]/.test(run) ? [run] : thai(run)))
    .filter((t) => !STOP.has(t))
    .map(stem);
}

/** "assign" ~ "assignment": one is a prefix of the other, the shorter 4+ letters. */
function related(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

type Fields = { id: Set<string>; title: Set<string>; summary: Set<string>; docs: Set<string> };
const WEIGHTS: [keyof Fields, number][] = [["id", 4], ["title", 3], ["summary", 2], ["docs", 1]];
const indexed = new WeakMap<Operation, { fields: Fields; idScale: number }>();

function index(op: Operation) {
  let x = indexed.get(op);
  if (!x) {
    const name = new Set(tokens(op.id.slice(op.id.indexOf(".") + 1)));
    x = {
      fields: { id: new Set(tokens(op.id)), title: new Set(tokens(op.title)), summary: new Set(tokens(op.summary)), docs: new Set(tokens(op.docs)) },
      // An id word counts less in a longer id: "gpa" is all of gpa_what_if's id but half of its meaning.
      idScale: 1 / Math.sqrt(Math.max(1, name.size)),
    };
    indexed.set(op, x);
  }
  return x;
}

/**
 * One query word in an operation: its best field (exact 1 > synonym 0.8 > prefix-related 0.5,
 * times the field weight) plus a quarter of the other fields, so an operation that is about
 * the word in title, summary and docs beats one that only names it once.
 */
function wordScore({ fields, idScale }: ReturnType<typeof index>, word: string): number {
  const synonyms = SYNONYMS.filter((g) => g.includes(word)).flat();
  const scores = WEIGHTS.map(([field, weight]) => {
    const set = fields[field];
    const w = field === "id" ? weight * idScale : weight;
    if (set.has(word)) return w;
    if (synonyms.some((s) => set.has(s))) return w * 0.8;
    if (word.length >= 4 && [...set].some((t) => related(t, word))) return w * 0.5;
    return 0;
  });
  const best = Math.max(...scores);
  return best + 0.25 * (scores.reduce((a, b) => a + b, 0) - best);
}

const isMoodle = (op: Operation) => op.platform === "moodle";
/** Curated operations answer student questions directly; raw Moodle functions are building blocks. */
const CURATED_BOOST = 1.5;
/** mu_call refuses writes: they stay findable (so an agent can explain them) but rank below reads. */
const WRITE_PENALTY = 0.5;
/** A course code such as "itcs214" (tokens are lower case). */
const COURSE_CODE = /^[a-z]{2,4}\d{3}$/;
/** A course code in the question counts like a summary word for operations that take a `course` argument. */
const COURSE_ARG = 2;
const takesCourse = (op: Operation) => Object.hasOwn((op.input.properties as object | undefined) ?? {}, "course");

/**
 * Rank operations for a free-text question (English or Thai). Curated operations rank above
 * raw moodle.* functions, and reads over writes.
 */
export function search(ops: Operation[], query: string, opts: { platform?: string; limit?: number } = {}): SearchHit[] {
  const words = [...new Set(tokens(query))];
  // Two or more words in a row in the id ("forum discussions" in mod_forum_get_forum_discussions).
  const phrase = words.length > 1 ? words.join("_") : undefined;
  const codes = words.filter((w) => COURSE_CODE.test(w)).length;
  return ops
    .filter((op) => !opts.platform || op.platform === opts.platform)
    .map((op) => {
      const x = index(op);
      const bonus = phrase && op.id.toLowerCase().replaceAll(".", "_").includes(phrase) ? 2 : 0;
      const score = words.reduce((sum, w) => sum + wordScore(x, w), bonus) + (codes && takesCourse(op) ? codes * COURSE_ARG : 0);
      return { op, score: score * (isMoodle(op) ? 1 : CURATED_BOOST) * (op.kind === "write" ? WRITE_PENALTY : 1) };
    })
    .filter((s) => s.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(isMoodle(a.op)) - Number(isMoodle(b.op)) ||
        Number(a.op.kind === "write") - Number(b.op.kind === "write") ||
        a.op.id.localeCompare(b.op.id),
    )
    .slice(0, opts.limit ?? 10)
    .map(({ op }) => ({ id: op.id, title: op.title, summary: op.summary, kind: op.kind }));
}
