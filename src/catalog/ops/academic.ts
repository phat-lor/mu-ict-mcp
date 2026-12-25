import type { Document, Element } from "domhandler";
import { findAll, findOne, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { SessionRenewedError, type Page } from "../../auth/sso.ts";
import type { FormState } from "../../webforms/form.ts";
import { SignedOutError } from "../../webforms/postback.ts";
import { pickListed, semesterInput, type Semester } from "../semester.ts";
import { byId, clean } from "../html.ts";
import type { Context, JsonSchema, Operation } from "../types.ts";

// e-Registration and e-Payment on academic.ict.mahidol.ac.th: WebForms pages whose semester
// dropdown posts back asynchronously.
// Both keep the selected semester and the "current slip" in the server session, so every call
// to one service runs in one critical section (switch → detail → slip), one at a time.
// e-Payment ends the whole AD FS SSO session if a signed-out redirect is followed: MuSession refuses /adfs/oauth2/logout, and here a slip URL is requested once, right after
// the Detail postback that produced it, and never again by this module.
// Residual gaps outside this module (they need a no-follow/no-replay option in MuSession.request,
// src/auth/sso.ts): a Slip.aspx → Error.aspx 302 is followed, ending the e-Registration app session
// (detected afterwards and signed in again), and if a slip request passes AD FS, MuSession replays
// it once, which is a second GET of that slip URL.

const EREG = "e-registration";
const EPAY = "e-payment";
const EREG_MAIN = "/Student/e-Registration/Main.aspx";
const EPAY_LIST = "/Student/e-Payment/InvoiceList.aspx";

// ---------------------------------------------------------------- semesters

export type { Semester };

const semesterArg = (all = false): JsonSchema => ({
  ...semesterInput({
    all,
    note: 'Against the semesters this page lists: "current" is the teaching semester or the newest listed one before it, "next" the first listed after it' + (all ? '; "all" reads every listed semester' : ""),
  }),
  default: "current",
});
const SemesterSchema = { type: "object", properties: { code: { type: "string" }, label: { type: "string" } }, required: ["code", "label"] };

// ---------------------------------------------------------------- HTML helpers

const idText = (doc: Document, id: string) => {
  const el = byId(doc, id);
  return el ? clean(textContent(el)) : null;
};
const cells = (tr: Element) => tr.children.filter((c): c is Element => c.type === "tag" && (c.name === "td" || c.name === "th"));

/** `27/07/2026` → `2026-07-27`; empty → null. */
function isoDate(text: string | null): string | null {
  if (!text) return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (!m) throw new Error(`Unexpected date "${text}" (expected dd/MM/yyyy).`);
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** `1,000.00` → 1000. */
function amount(text: string): number {
  const n = Number(text.replace(/,/g, ""));
  if (text === "" || !Number.isFinite(n)) throw new Error(`Unexpected amount "${text}".`);
  return n;
}

/**
 * Data rows of a GridView, as text keyed by the columns asked for. Columns are found by their
 * header (the grids have no per-cell ids, and e-Payment's has an extra No. column and the
 * `Anount` typo). Rows with fewer cells than the header (totals with colspan) are returned raw.
 */
function grid<K extends string>(table: Element, want: Record<K, RegExp>) {
  const trs = findAll((e) => e.name === "tr", table.children);
  const header = trs.find((tr) => cells(tr).some((c) => c.name === "th"));
  if (!header) {
    if (trs.length <= 1) return []; // a GridView's empty-data table: one cell, no header
    throw new Error(`Table #${table.attribs.id} has no header row.`);
  }
  const names = cells(header).map((c) => clean(textContent(c)));
  const index = {} as Record<K, number>;
  for (const [key, re] of Object.entries(want) as [K, RegExp][]) {
    index[key] = names.findIndex((n) => re.test(n));
    if (index[key] < 0) throw new Error(`Table #${table.attribs.id} has no "${re.source}" column (headers: ${names.join(" | ")}).`);
  }
  return trs
    .filter((tr) => tr !== header)
    .map((tr) => {
      const tds = cells(tr);
      const full = tds.length === names.length;
      const row = {} as Record<K, string>;
      if (full) for (const key of Object.keys(index) as K[]) row[key] = clean(textContent(tds[index[key]]));
      return { full, row, texts: tds.map((c) => clean(textContent(c))), el: tr };
    });
}

/** The `__doPostBack` target of a grid row's Detail link, checked to be a Detail control. */
function detailTarget(tr: Element, suffix: string): string {
  const a = findOne((e) => e.name === "a" && /__doPostBack/.test(e.attribs.href ?? ""), tr.children);
  const target = a && /__doPostBack\('([^']+)'/.exec(a.attribs.href!)?.[1];
  if (!target || !target.endsWith(suffix)) throw new Error(`A row has no ${suffix} link.`);
  return target;
}

function dropdown(doc: Document, id: string): { options: Semester[]; selected: string | null } {
  const select = byId(doc, id);
  if (!select) throw new Error(`The page has no semester list (#${id}); its layout may have changed.`);
  const opts = findAll((e) => e.name === "option", select.children);
  return {
    options: opts.map((o) => ({ code: o.attribs.value ?? "", label: clean(textContent(o)) })),
    selected: opts.find((o) => "selected" in o.attribs)?.attribs.value ?? null,
  };
}

// ---------------------------------------------------------------- slips (both apps)

export type Subject = {
  code: string;
  name: string;
  credits: number;
  lecture: number;
  lab: number;
  /** N Normal, A Add, D Drop, W Withdraw. */
  regStatus: string;
  /** A Audit, C Continue, E Repeat, N Normal, P Progress, R Regrade. */
  gradeStatus: string;
  repeatRegrade: string | null;
};
type Credits = { credits: number; lecture: number; lab: number };

/** `3 (3 - 0)` / `3 (3-0)` → credits (lecture - lab). */
function credits(text: string): Credits {
  const m = /^(\d+)\s*\(\s*(\d+)\s*-\s*(\d+)\s*\)$/.exec(text);
  if (!m) throw new Error(`Unexpected credit "${text}" (expected "C (L - P)").`);
  return { credits: Number(m[1]), lecture: Number(m[2]), lab: Number(m[3]) };
}

function subjectTable(doc: Document, id: string): { subjects: Subject[]; totalCredits: Credits | null } {
  const table = byId(doc, id);
  if (!table) throw new Error(`The slip has no subject table (#${id}).`);
  const subjects: Subject[] = [];
  let totalCredits: Credits | null = null;
  const rows = grid(table, { code: /^Subject Code$/, name: /^Subject Name$/, credit: /^Credit$/, r: /^R\*$/, g: /^G\*$/, rr: /^Repeat/ });
  for (const { full, row, texts } of rows) {
    if (!full) throw new Error(`Subject table row with ${texts.length} cells.`);
    // The totals row has no subject code; its credit cell holds the sum.
    if (!row.code) {
      totalCredits = credits(row.credit);
      continue;
    }
    subjects.push({ code: row.code, name: row.name, ...credits(row.credit), regStatus: row.r, gradeStatus: row.g, repeatRegrade: row.rr || null });
  }
  return { subjects, totalCredits };
}

/** Fee lines and total; `No Tuition Fee to pay` (add/drop/withdraw slips) is no lines and a 0 total. */
function feeTable<T extends number | null>(doc: Document, id: string, parse: (text: string) => T) {
  const table = byId(doc, id);
  if (!table) throw new Error(`The slip has no fee table (#${id}).`);
  const fees: { name: string; amount: T }[] = [];
  let total: number | null = null;
  for (const { full, row, texts } of grid(table, { name: /^Fee Name$/, amount: /^A[nm]ount/ })) {
    if (texts.length === 1 && /no tuition fee/i.test(texts[0])) return { fees: [], total: 0 };
    if (texts.includes("Total")) total = parse(texts.at(-1)!);
    else if (full) fees.push({ name: row.name, amount: parse(row.amount) });
    else throw new Error(`Fee table row with ${texts.length} cells.`);
  }
  return { fees, total };
}

const SubjectSchema = {
  type: "object",
  properties: {
    code: { type: "string" },
    name: { type: "string", description: "As printed on the slip; often truncated or upper case" },
    credits: { type: "integer" },
    lecture: { type: "integer" },
    lab: { type: "integer" },
    regStatus: { type: "string", description: "N Normal, A Add, D Drop, W Withdraw" },
    gradeStatus: { type: "string", description: "A Audit, C Continue, E Repeat, N Normal, P Progress, R Regrade" },
    repeatRegrade: { type: ["string", "null"], description: "e.g. the semester of the earlier attempt" },
  },
};
const CreditsSchema = { type: ["object", "null"], properties: { credits: { type: "integer" }, lecture: { type: "integer" }, lab: { type: "integer" } } };
const FeesSchema = { type: "array", items: { type: "object", properties: { name: { type: "string" }, amount: { type: "number" } } } };

// ---------------------------------------------------------------- session plumbing

/**
 * Run `fn` after every earlier exclusive call for this service has finished, in the session's own
 * queue, which mu_status's probes join too: nothing lands between a semester switch and its slip.
 */
function serial<T>(ctx: Context, service: string, fn: () => Promise<T>): Promise<T> {
  return ctx.session.exclusive(service, fn);
}

/**
 * Once more after the app session had ended mid-chain. The session has already signed in again
 * (postback.ts for a pageRedirect to Default.aspx; MuSession.request for a postback or slip URL
 * of the old session), and `fn` starts over from a fresh GET, so no stale __VIEWSTATE or slip URL
 * is ever replayed.
 */
async function retrySignedOut<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof SignedOutError || e instanceof SessionRenewedError)) throw e;
    return fn();
  }
}

/** A redirect from a postback, checked to stay on the service's origin and go to `page`. */
function redirectTo(ctx: Context, service: string, url: string | undefined, page: RegExp): string {
  if (!url) throw new Error(`${service} did not open the detail page (no redirect).`);
  const u = new URL(url);
  if (u.origin !== ctx.session.service(service).origin) {
    throw new Error(`${service} redirected to ${u.host}${u.pathname} instead of the detail page; aborted without following it, to keep the MU sign-in alive.`);
  }
  if (!page.test(u.pathname)) throw new Error(`${service} redirected to ${u.pathname} instead of the detail page; aborted.`);
  return u.href;
}

// ---------------------------------------------------------------- e-Registration

// X.XX is an unavailable amount on e-Registration. Keep e-Payment totals strictly numeric.
const registrationAmount = (text: string) => text === "X.XX" ? null : amount(text);

export type Transaction = {
  no: number;
  semester: string;
  invoiceNo: string;
  type: string;
  registerDate: string | null;
  amount: number | null;
  paidDate: string | null;
  receiptNo: string | null;
  status: string | null;
  paid: boolean;
};

/** Main.aspx (or its updated form after a delta): the selected semester and its transactions. */
export function parseEregMain(doc: Document) {
  const { options, selected } = dropdown(doc, "body_ddlSemester");
  const table = byId(doc, "body_grvInvTrans");
  const notEnrolled = byId(doc, "body_divNotEnroll") !== null;
  const transactions: (Transaction & { target: string })[] = [];
  if (table) {
    const rows = grid(table, {
      semester: /^Semester$/,
      invoiceNo: /^Invoice No/,
      type: /^R\. Type$/,
      date: /^Register Date$/,
      amount: /^Amount/,
      paid: /^Paid Date$/,
      receipt: /^Receipt No/,
      status: /^Register Status$/,
    });
    for (const [i, { full, row, el }] of rows.entries()) {
      if (!full) throw new Error("e-Registration transaction row with missing cells.");
      transactions.push({
        no: i + 1,
        semester: row.semester,
        invoiceNo: row.invoiceNo,
        type: row.type,
        registerDate: isoDate(row.date),
        amount: registrationAmount(row.amount),
        paidDate: isoDate(row.paid || null),
        receiptNo: row.receipt || null,
        status: row.status || null,
        paid: row.paid !== "",
        target: detailTarget(el, "$btnViewDetail"),
      });
    }
  }
  if (!table && !notEnrolled) throw new Error("e-Registration's main page has neither a transaction table nor the not-enrolled notice.");
  return { options, selected, notEnrolled: notEnrolled && transactions.length === 0, transactions };
}

export type EregSlip = {
  semester: string | null;
  invoiceNo: string | null;
  registerDate: string | null;
  subjects: Subject[];
  totalCredits: Credits | null;
  fees: { name: string; amount: number | null }[];
  total: number | null;
  paidDate: string | null;
  receiptNo: string | null;
};

export function parseEregSlip(page: Page): EregSlip {
  const doc = parseDocument(page.body, { decodeEntities: true });
  if (!byId(doc, "body_lblInvoiceNo")) throw new Error("e-Registration's slip page has no invoice number (#body_lblInvoiceNo); its layout may have changed.");
  return {
    semester: idText(doc, "body_lblSemesterText"),
    invoiceNo: idText(doc, "body_lblInvoiceNo"),
    registerDate: isoDate(idText(doc, "body_lblRegisDate")),
    ...subjectTable(doc, "body_gvSubjectSlip"),
    ...feeTable(doc, "body_gvInvoiceSlip", registrationAmount),
    // Only rendered for a paid transaction ("Receipt"); an unpaid one is headed "Invoice Slip".
    paidDate: isoDate(idText(doc, "body_lblPaidDate")),
    receiptNo: idText(doc, "body_lblReceiptNo") || null,
  };
}

export type Course = Omit<Subject, "regStatus"> & { status: "registered" | "withdrawn"; invoiceNo: string };

/**
 * What the student is registered in: the slips in date order, N/A rows add a subject,
 * D rows remove it, W rows keep it as withdrawn (it stays on the transcript as W).
 */
export function foldCourses(slips: { invoiceNo: string; registerDate: string | null; subjects: Subject[] }[]): Course[] {
  const ordered = slips.map((s, i) => ({ s, i })).sort((a, b) => (a.s.registerDate ?? "").localeCompare(b.s.registerDate ?? "") || a.i - b.i);
  const courses = new Map<string, Course>();
  for (const { s } of ordered) {
    for (const { regStatus, ...subject } of s.subjects) {
      if (regStatus === "D") courses.delete(subject.code);
      else courses.set(subject.code, { ...subject, status: regStatus === "W" ? "withdrawn" : "registered", invoiceNo: s.invoiceNo });
    }
  }
  return [...courses.values()];
}

const isEregSignedOut = (page: Page) => /\/Default\.aspx$/i.test(new URL(page.url).pathname) || page.body.includes('name="btnOAuthLogin"');

async function eregMainForm(ctx: Context): Promise<FormState> {
  let page = await ctx.session.request(EREG, EREG_MAIN);
  if (isEregSignedOut(page)) {
    await ctx.session.resignIn(EREG);
    page = await ctx.session.request(EREG, EREG_MAIN);
    if (isEregSignedOut(page)) throw new Error("e-Registration is still signed out after signing in again.");
  }
  return ctx.webforms.readForm(page);
}

/** Main's form showing `code` (the selection is sticky per session, so only post when needed). */
async function eregSwitch(ctx: Context, form: FormState, code: string): Promise<FormState> {
  if (dropdown(form.doc, "body_ddlSemester").selected === code) return form;
  const r = await ctx.webforms.postback(EREG, form, {
    target: "ctl00$body$ddlSemester",
    fields: { ctl00$body$ddlSemester: code },
    async: { panel: "ctl00$body$UpdatePanel1" },
  });
  if (r.kind !== "delta" || !r.form) throw new Error("e-Registration did not switch semester (unexpected redirect).");
  if (dropdown(r.form.doc, "body_ddlSemester").selected !== code) throw new Error(`e-Registration did not switch to semester ${code}.`);
  return r.form;
}

/** Detail postback → pageRedirect to Slip.aspx → GET it at once. */
async function eregSlip(ctx: Context, form: FormState, target: string): Promise<EregSlip> {
  const r = await ctx.webforms.postback(EREG, form, { target, async: { panel: "ctl00$body$UpdatePanel1" } });
  const url = redirectTo(ctx, EREG, r.kind === "delta" ? r.delta.pageRedirect : undefined, /\/e-Registration\/Slip\.aspx$/i);
  const page = await ctx.session.request(EREG, url, { sessionBound: true });
  const path = new URL(page.url).pathname;
  // Slip.aspx with no slip selected goes to Error.aspx, which ends the app session.
  if (/\/Error\.aspx$/i.test(path) || isEregSignedOut(page)) {
    await ctx.session.resignIn(EREG);
    throw new Error(`e-Registration sent the slip request to ${path} (no slip selected or session ended); signed in again, call the operation again.`);
  }
  return parseEregSlip(page);
}

const sameNo = (a: string | null, b: string | null) => (a ?? "").replace(/^0+/, "") === (b ?? "").replace(/^0+/, "");

export type RegistrationOutput = {
  semester: Semester;
  enrolled: boolean;
  transactions: (Transaction & { slip: Omit<EregSlip, "semester" | "invoiceNo" | "registerDate"> })[];
  courses: Course[];
  credits: { registered: number; withdrawn: number };
  note?: string;
};

async function registration(ctx: Context, arg: string): Promise<RegistrationOutput> {
  let form = await eregMainForm(ctx);
  const semester = pickListed(arg, dropdown(form.doc, "body_ddlSemester").options);
  form = await eregSwitch(ctx, form, semester.code);
  const main = parseEregMain(form.doc);
  const out: RegistrationOutput = { semester, enrolled: !main.notEnrolled, transactions: [], courses: [], credits: { registered: 0, withdrawn: 0 } };
  if (main.notEnrolled) {
    out.note = `Not registered for ${semester.label}: e-Registration shows "You have not enroll the course(s)" (Normal Registration not done yet).`;
    return out;
  }
  for (const [i, { target, ...t }] of main.transactions.entries()) {
    if (i > 0) form = await eregSwitch(ctx, await eregMainForm(ctx), semester.code); // the previous Detail left Main
    const { semester: slipSemester, invoiceNo, registerDate: _, ...slip } = await eregSlip(ctx, form, target);
    if (slipSemester !== semester.label || !sameNo(invoiceNo, t.invoiceNo)) {
      throw new Error(`e-Registration opened the slip of ${slipSemester} invoice ${invoiceNo} instead of ${semester.label} invoice ${t.invoiceNo}; aborted.`);
    }
    out.transactions.push({ ...t, slip });
  }
  out.courses = foldCourses(out.transactions.map((t) => ({ invoiceNo: t.invoiceNo, registerDate: t.registerDate, subjects: t.slip.subjects })));
  for (const c of out.courses) out.credits[c.status] += c.credits;
  return out;
}

// ---------------------------------------------------------------- e-Payment

export type Invoice = {
  semester: Semester;
  no: number;
  invoiceNo: string;
  registDate: string | null;
  registType: string;
  subjects: number;
  amount: number;
  paidDate: string | null;
  receiptNo: string | null;
  paid: boolean;
};

/** InvoiceList.aspx (or its form after a delta). A semester without invoices has no grid rows. */
export function parseInvoiceList(doc: Document) {
  const { options, selected } = dropdown(doc, "ContentPlaceHolder1_ddlQuarter");
  const semester = options.find((o) => o.code === selected) ?? null;
  const table = byId(doc, "ContentPlaceHolder1_gvInvoiceList");
  const invoices: (Invoice & { target: string })[] = [];
  if (table && semester) {
    const rows = grid(table, {
      invoiceNo: /^Invoice No/,
      date: /^Regist\. Date$/,
      type: /^Regist\. Type$/,
      subjects: /^#Subj/,
      amount: /^A[nm]ount/,
      paid: /^Paid Date$/,
      receipt: /^Receipt No/,
    });
    for (const [i, { full, row, el }] of rows.entries()) {
      if (!full) continue; // GridView "no data" row
      invoices.push({
        semester,
        no: i + 1,
        invoiceNo: row.invoiceNo,
        registDate: isoDate(row.date),
        registType: row.type,
        subjects: Number(row.subjects),
        amount: amount(row.amount),
        paidDate: isoDate(row.paid || null),
        receiptNo: row.receipt || null,
        paid: row.paid !== "",
        target: detailTarget(el, "$btnDetail"),
      });
    }
  }
  return { options, semester, invoices };
}

export type InvoiceDetail = {
  semester: string | null;
  invoiceNo: string | null;
  registDate: string | null;
  subjects: Subject[];
  totalCredits: Credits | null;
  fees: { name: string; amount: number }[];
  total: number | null;
  heading: string | null;
  paid: boolean;
  paidDate: string | null;
  receiptNo: string | null;
  statusMessage: string | null;
  canPay: boolean;
};

export function parseInvoiceSlip(page: Page): InvoiceDetail {
  const doc = parseDocument(page.body, { decodeEntities: true });
  if (!byId(doc, "ContentPlaceHolder1_lblInvoiceNo")) {
    throw new Error("e-Payment's invoice page has no invoice number (#ContentPlaceHolder1_lblInvoiceNo); its layout may have changed.");
  }
  const paidDate = isoDate(idText(doc, "ContentPlaceHolder1_lblPaidDate") || null);
  const pay = byId(doc, "ContentPlaceHolder1_btnPaid");
  return {
    semester: idText(doc, "ContentPlaceHolder1_lblSemester"),
    invoiceNo: idText(doc, "ContentPlaceHolder1_lblInvoiceNo"),
    registDate: isoDate(idText(doc, "ContentPlaceHolder1_lblRegistDate")),
    ...subjectTable(doc, "ContentPlaceHolder1_gvSubjectSlip"),
    ...feeTable(doc, "ContentPlaceHolder1_gvInvoiceSlip", amount),
    heading: idText(doc, "ContentPlaceHolder1_lblHeaderInvoiceText"),
    paid: paidDate !== null,
    paidDate,
    receiptNo: idText(doc, "ContentPlaceHolder1_lblReceiptNo") || null,
    statusMessage: idText(doc, "ContentPlaceHolder1_lblCompleteMessage") || null,
    canPay: pay !== null && !("disabled" in pay.attribs),
  };
}

/**
 * Signed out, e-Payment answers 302 to the AD FS sign-out URL; MuSession.request does not follow
 * it, signs in to e-Payment again and replays this GET.
 */
async function epayListForm(ctx: Context): Promise<FormState> {
  return ctx.webforms.readForm(await ctx.session.request(EPAY, EPAY_LIST));
}

/** The list form showing `code`. The page's own viewstate is valid for any semester. */
async function epaySwitch(ctx: Context, form: FormState, code: string): Promise<FormState> {
  if (dropdown(form.doc, "ContentPlaceHolder1_ddlQuarter").selected === code) return form;
  const r = await ctx.webforms.postback(EPAY, form, {
    target: "ctl00$ContentPlaceHolder1$ddlQuarter",
    fields: { ctl00$ContentPlaceHolder1$ddlQuarter: code },
    async: { panel: "ctl00$ContentPlaceHolder1$UpdatePanel1" },
  });
  if (r.kind !== "delta" || !r.form) throw new Error("e-Payment did not switch semester (unexpected redirect).");
  if (dropdown(r.form.doc, "ContentPlaceHolder1_ddlQuarter").selected !== code) throw new Error(`e-Payment did not switch to semester ${code}.`);
  return r.form;
}

export type InvoicesOutput = { semesters: Semester[]; invoices: Invoice[]; unpaid: { count: number; amount: number } };

async function invoices(ctx: Context, arg: string): Promise<InvoicesOutput> {
  const form = await epayListForm(ctx);
  const { options } = dropdown(form.doc, "ContentPlaceHolder1_ddlQuarter");
  const semesters = arg.trim().toLowerCase() === "all" ? options : [pickListed(arg, options)];
  const out: InvoicesOutput = { semesters, invoices: [], unpaid: { count: 0, amount: 0 } };
  for (const s of semesters) {
    for (const { target: _, ...inv } of parseInvoiceList((await epaySwitch(ctx, form, s.code)).doc).invoices) out.invoices.push(inv);
  }
  for (const inv of out.invoices) {
    if (inv.paid) continue;
    out.unpaid.count++;
    out.unpaid.amount += inv.amount;
  }
  return out;
}

export type InvoiceDetailOutput = Omit<InvoiceDetail, "semester"> & { semester: Semester };

async function invoiceDetail(ctx: Context, args: { semester: string; invoiceNo?: string; row?: number }): Promise<InvoiceDetailOutput> {
  let form = await epayListForm(ctx);
  const semester = pickListed(args.semester, dropdown(form.doc, "ContentPlaceHolder1_ddlQuarter").options);
  form = await epaySwitch(ctx, form, semester.code);
  const list = parseInvoiceList(form.doc).invoices;
  const listed = () => list.map((i) => `row ${i.no}: invoice ${i.invoiceNo}`).join(", ") || "none";
  const pick =
    args.invoiceNo !== undefined
      ? list.filter((i) => sameNo(i.invoiceNo, args.invoiceNo!))
      : args.row !== undefined
        ? list.filter((i) => i.no === args.row)
        : list.length === 1
          ? list
          : [];
  if (pick.length !== 1) {
    throw new Error(`Choose one invoice of ${semester.label} with invoiceNo or row (listed: ${listed()}).`);
  }
  const r = await ctx.webforms.postback(EPAY, form, { target: pick[0].target, async: { panel: "ctl00$ContentPlaceHolder1$UpdatePanel1" } });
  const url = redirectTo(ctx, EPAY, r.kind === "delta" ? r.delta.pageRedirect : undefined, /\/e-Payment\/InvoiceSlip\.aspx$/i);
  // Fetched once, now: the slip URL is only valid right after its Detail postback,
  // so it is never replayed in a new app session (sessionBound).
  const slip = parseInvoiceSlip(await ctx.session.request(EPAY, url, { sessionBound: true }));
  if (slip.semester !== semester.label || !sameNo(slip.invoiceNo, pick[0].invoiceNo)) {
    throw new Error(`e-Payment opened ${slip.semester} invoice ${slip.invoiceNo} instead of ${semester.label} invoice ${pick[0].invoiceNo}; aborted.`);
  }
  return { ...slip, semester };
}

// ---------------------------------------------------------------- operations

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const semesters: Operation<Record<string, never>> = {
  id: "eregistration.semesters",
  platform: "eregistration",
  service: EREG,
  title: "Registration semesters",
  summary: "Which semesters can I look up in e-Registration, and which are the current and the next (registration) semester?",
  kind: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: {
    type: "object",
    properties: {
      semesters: { type: "array", items: SemesterSchema },
      current: { ...SemesterSchema, type: ["object", "null"] },
      next: { ...SemesterSchema, type: ["object", "null"] },
    },
    required: ["semesters", "current", "next"],
  },
  docs: `Reads e-Registration's semester dropdown (\`#body_ddlSemester\` on Main.aspx).

**Returns** \`semesters\` (newest first) as \`{code, label}\`, plus \`current\` and \`next\` as \`eregistration.registration\` would resolve them.

**Reading it**

- Codes are \`YYn\`: YY = Buddhist-era year mod 100, n = term (3 = summer). \`691\` = 1/2026, \`692\` = 2/2026, \`683\` = 3/2025 (summer of academic year 2025, June–July 2026).
- The list holds only semesters the student has records in, plus the registration-target semester. Summer appears only if the student took one.
- \`current\` is the teaching semester by date, or the newest listed one before it. \`next\` is the first listed semester after it: normally the one being registered for.
- The teaching semester starts on the faculty calendar's class-begin date where it is known (1/2026: 2026-08-03, 2/2026: 2027-01-04, 3/2026: 2027-05-31) and otherwise on 1 August, 1 January or 1 June; it stays current through the break after its finals. Near a term change, check \`semesters\` and pass an explicit \`1/2026\` or code instead of \`current\`/\`next\`.
- The dropdown's pre-selected value is not reported: e-Registration keeps the last selection per session, so it says nothing about the calendar.

**Related:** \`eregistration.registration\` (what is registered, per semester), \`epayment.invoices\` (what was billed and paid).`,
  examples: [{}],
  run: (ctx) =>
    serial(ctx, EREG, async () => {
      const { options } = dropdown((await eregMainForm(ctx)).doc, "body_ddlSemester");
      const pick = (arg: string) => {
        try {
          return pickListed(arg, options);
        } catch {
          return null;
        }
      };
      return { semesters: options, current: pick("current"), next: pick("next") };
    }),
  text: (out: { semesters: Semester[]; current: Semester | null; next: Semester | null }) =>
    [
      `Semesters: ${out.semesters.map((s) => `${s.label} (${s.code})`).join(", ")}`,
      `Current: ${out.current ? `${out.current.label} (${out.current.code})` : "none listed"}`,
      `Next: ${out.next ? `${out.next.label} (${out.next.code})` : "none listed"}`,
    ].join("\n"),
};

const RegistrationAmountSchema = { type: ["number", "null"], description: "Baht, or null for the X.XX placeholder" };
const TransactionSchema = {
  type: "object",
  properties: {
    no: { type: "integer", description: "Row in e-Registration's list, from 1" },
    semester: { type: "string" },
    invoiceNo: { type: "string" },
    type: { type: "string", description: "Normal, Add or Drop (withdrawals are Drop transactions whose slip says W)" },
    registerDate: { type: ["string", "null"], description: "YYYY-MM-DD" },
    amount: RegistrationAmountSchema,
    paidDate: { type: ["string", "null"], description: "YYYY-MM-DD; null when unpaid or nothing to pay" },
    receiptNo: { type: ["string", "null"] },
    status: { type: ["string", "null"], description: "Register Status, e.g. Completed; null on add/drop rows" },
    paid: { type: "boolean" },
    slip: {
      type: "object",
      properties: {
        subjects: { type: "array", items: SubjectSchema },
        totalCredits: CreditsSchema,
        fees: { type: "array", items: { type: "object", properties: { name: { type: "string" }, amount: RegistrationAmountSchema } } },
        total: { type: ["number", "null"] },
        paidDate: { type: ["string", "null"] },
        receiptNo: { type: ["string", "null"] },
      },
    },
  },
};

const registrationOp: Operation<{ semester: string }> = {
  id: "eregistration.registration",
  platform: "eregistration",
  service: EREG,
  title: "Registered courses and registration transactions",
  summary: "What am I officially registered in for a semester (after add/drop/withdraw), and what did registration cost?",
  kind: "read",
  input: { type: "object", properties: { semester: semesterArg() }, additionalProperties: false },
  output: {
    type: "object",
    properties: {
      semester: SemesterSchema,
      enrolled: { type: "boolean", description: "false when e-Registration shows the not-enrolled notice" },
      transactions: { type: "array", items: TransactionSchema },
      courses: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ...SubjectSchema.properties,
            status: { enum: ["registered", "withdrawn"] },
            invoiceNo: { type: "string", description: "Transaction that last changed it" },
          },
        },
      },
      credits: { type: "object", properties: { registered: { type: "integer" }, withdrawn: { type: "integer" } } },
      note: { type: "string" },
    },
    required: ["semester", "enrolled", "transactions", "courses", "credits"],
  },
  docs: `The registrar's record of a semester from e-Registration: every registration transaction (Normal, Add, Drop) with its slip, folded into the list of registered courses. This is the authoritative answer to "what am I registered in"; MyCourses enrolment, the portal timetable and Subject Selection are downstream or planning views.

**How it works:** opens Main.aspx, switches the semester, then for each transaction posts its Detail button and reads the slip page straight away, one at a time. It makes 2–3 requests per transaction, so call it once per semester you need.

**Returns**

- \`transactions\`: masked transaction and slip amounts (X.XX) are null, never zero. One per row of the list, in list order: \`type\` (Normal / Add / Drop), \`registerDate\`, \`amount\`, \`paidDate\`, \`receiptNo\`, \`status\` ("Completed" or null), and \`slip\` with the \`subjects\` on that transaction, \`fees\` (\`[]\` with \`total: 0\` means "No Tuition Fee to pay", the normal case for add/drop/withdraw) and \`total\`.
- \`courses\`: the slips folded in date order. N (Normal) and A (Add) subjects are added, D (Drop) subjects are removed, and W (Withdraw) subjects stay with \`status: "withdrawn"\`, because a W remains on the transcript. \`credits.registered\` sums the registered ones.
- \`enrolled: false\` with a \`note\`: the semester shows "You have not enroll the course(s)", meaning Normal Registration has not been done for it. This is the usual state of the next semester before its registration window.

**Gotchas**

- Withdrawals come as **Drop** transactions; only the slip's R* = W tells them apart.
- A Drop row's register date can fall after the semester ended; it is the transaction date.
- Subject names on slips are truncated or upper case; join with other services on \`semester code + course code\` (e.g. \`691:ITCS214\`), never on names.
- \`gradeStatus\` E = repeat (re-taking a course; \`repeatRegrade\` then shows the earlier semester), A = audit.
- e-Payment is the finance record: for what is owed or paid use \`epayment.invoices\`.
- Read-only: registration, add/drop/withdraw, leave, cancel and printing the one-time original receipt are never done here; tell the student to use the site.

**Related:** \`eregistration.semesters\`, \`epayment.invoices\`, \`epayment.invoice_detail\`, \`mycourses.courses\`.`,
  examples: [{ semester: "current" }, { semester: "next" }, { semester: "3/2025" }],
  run: (ctx, { semester }) => serial(ctx, EREG, () => retrySignedOut(() => registration(ctx, semester))),
  text: (out: RegistrationOutput) => {
    const lines = [`e-Registration ${out.semester.label} (${out.semester.code})`];
    if (!out.enrolled) return [...lines, out.note ?? "Not enrolled."].join("\n");
    for (const t of out.transactions) {
      lines.push(
        `${t.type} invoice ${t.invoiceNo} ${t.registerDate ?? ""}: ${t.amount === null ? "amount unavailable" : money(t.amount) + " Baht"}, ` +
          `${t.paidDate ? `paid ${t.paidDate} receipt ${t.receiptNo}` : t.amount === null ? "no paid date listed" : t.amount ? "unpaid" : "nothing to pay"}${t.status ? `, ${t.status}` : ""}`,
      );
    }
    lines.push("", "Courses:");
    for (const c of out.courses) lines.push(`${c.code}  ${c.credits} cr  ${c.status === "withdrawn" ? "W  " : ""}${c.name}`);
    lines.push(`Registered credits: ${out.credits.registered}${out.credits.withdrawn ? `, withdrawn: ${out.credits.withdrawn}` : ""}`);
    return lines.join("\n");
  },
};

const InvoiceSchema = {
  type: "object",
  properties: {
    semester: SemesterSchema,
    no: { type: "integer", description: "Row in e-Payment's list, from 1 (the `row` for epayment.invoice_detail)" },
    invoiceNo: { type: "string" },
    registDate: { type: ["string", "null"], description: "YYYY-MM-DD" },
    registType: { type: "string", description: "N = Normal registration, A = Add" },
    subjects: { type: "integer", description: "Number of subjects on the invoice" },
    amount: { type: "number", description: "Baht" },
    paidDate: { type: ["string", "null"], description: "YYYY-MM-DD; null = not paid" },
    receiptNo: { type: ["string", "null"] },
    paid: { type: "boolean" },
  },
};

const invoicesOp: Operation<{ semester: string }> = {
  id: "epayment.invoices",
  platform: "epayment",
  service: EPAY,
  title: "Tuition invoices and payments",
  summary: "Have I paid my tuition fees? Invoices per semester with amount, paid date and receipt number, and what is still unpaid.",
  kind: "read",
  input: { type: "object", properties: { semester: semesterArg(true) }, additionalProperties: false },
  output: {
    type: "object",
    properties: {
      semesters: { type: "array", items: SemesterSchema, description: "Semesters read" },
      invoices: { type: "array", items: InvoiceSchema },
      unpaid: { type: "object", properties: { count: { type: "integer" }, amount: { type: "number" } } },
    },
    required: ["semesters", "invoices", "unpaid"],
  },
  docs: `e-Payment's invoice list (InvoiceList.aspx) for one semester, or every listed semester with \`"all"\`. e-Payment is the finance record of tuition and registration fees.

**Returns** \`invoices\` with \`invoiceNo\`, \`registDate\`, \`registType\` (N = Normal registration, A = Add), \`subjects\` (count), \`amount\` in Baht, \`paidDate\` and \`receiptNo\`, and \`paid\`. \`unpaid\` sums the invoices with no paid date.

**Reading it**

- **Unpaid = empty paid date.** An unpaid invoice is paid on the e-Payment site (Thai QR code or bank transfer with proof upload); this server never starts a payment. Payment deadlines are not shown here; see the registration calendar and announcements.
- e-Payment lists only semesters that have invoices (summer only if registered), so \`"next"\` usually fails before registration; that means no invoice yet, not an error in the account.
- An empty \`invoices\` list for a listed semester means e-Payment has no invoice for it.
- Invoice numbers match e-Registration's transactions for the same semester.

**Related:** \`epayment.invoice_detail\` (fee lines and subjects of one invoice), \`eregistration.registration\` (registered courses).`,
  examples: [{ semester: "current" }, { semester: "all" }],
  run: (ctx, { semester }) => serial(ctx, EPAY, () => retrySignedOut(() => invoices(ctx, semester))),
  text: (out: InvoicesOutput) =>
    [
      ...out.invoices.map(
        (i) =>
          `${i.semester.label} row ${i.no} invoice ${i.invoiceNo} (${i.registType}, ${i.subjects} subjects) ${money(i.amount)} Baht: ` +
          (i.paid ? `paid ${i.paidDate}, receipt ${i.receiptNo}` : "UNPAID"),
      ),
      out.invoices.length ? "" : `No invoices for ${out.semesters.map((s) => s.label).join(", ")}.`,
      `Unpaid: ${out.unpaid.count} (${money(out.unpaid.amount)} Baht)`,
    ]
      .filter((l, i, all) => l || i < all.length - 1)
      .join("\n"),
};

const invoiceDetailOp: Operation<{ semester: string; invoiceNo?: string; row?: number }> = {
  id: "epayment.invoice_detail",
  platform: "epayment",
  service: EPAY,
  title: "Invoice or receipt detail",
  summary: "What does one invoice cover: its fee lines, subjects and credits, and its receipt?",
  kind: "read",
  input: {
    type: "object",
    properties: {
      semester: semesterArg(),
      invoiceNo: { type: "string", pattern: "^\\d+$", description: "Invoice number from epayment.invoices" },
      row: { type: "integer", minimum: 1, description: "Row number (`no`) from epayment.invoices; used when invoiceNo is absent" },
    },
    additionalProperties: false,
  },
  output: {
    type: "object",
    properties: {
      semester: SemesterSchema,
      invoiceNo: { type: ["string", "null"] },
      registDate: { type: ["string", "null"] },
      subjects: { type: "array", items: SubjectSchema },
      totalCredits: CreditsSchema,
      fees: FeesSchema,
      total: { type: ["number", "null"] },
      heading: { type: ["string", "null"], description: '"Receipt" when paid' },
      paid: { type: "boolean" },
      paidDate: { type: ["string", "null"] },
      receiptNo: { type: ["string", "null"] },
      statusMessage: { type: ["string", "null"], description: 'e.g. "PAYMENT SUCCESS"' },
      canPay: { type: "boolean", description: "The site offers its pay button (unpaid invoice)" },
    },
    required: ["semester", "subjects", "fees", "paid", "canPay"],
  },
  docs: `One invoice from e-Payment: posts the invoice's Detail button and reads the slip page it redirects to, once.

**Choosing the invoice:** give \`invoiceNo\` (or \`row\`) from \`epayment.invoices\`. With neither, the semester must have exactly one invoice (the usual case).

**Returns** the slip's \`subjects\` (code, name, credits as lecture-lab, R* registration status N/A, G* grade status, repeat/regrade), \`totalCredits\`, \`fees\` (e.g. Academic Fee) and \`total\` in Baht, and the receipt block: \`paid\`, \`paidDate\`, \`receiptNo\`, \`statusMessage\` ("PAYMENT SUCCESS" when paid) and \`canPay\` (the site shows its pay button).

**Safety and errors**

- e-Payment ends the student's MU sign-in for every service if a stale invoice link or a signed-out redirect is followed. This operation fetches the slip only right after its own Detail click and never follows a redirect to the MU sign-out page. If e-Payment answers with one, its expired session is dropped, it is signed in again silently and the whole Detail-then-slip step is redone once; if it happens again the call stops with an error, and calling later is safe.
- Read-only: showing the QR code, uploading proof of payment and printing receipts are never done here.

**Related:** \`epayment.invoices\`, \`eregistration.registration\` (the same transaction as the registrar sees it, with add/drop/withdraw folded).`,
  examples: [{ semester: "current" }, { semester: "3/2025", row: 1 }],
  run: (ctx, args) => serial(ctx, EPAY, () => retrySignedOut(() => invoiceDetail(ctx, args))),
  text: (out: InvoiceDetailOutput) =>
    [
      `${out.semester.label} invoice ${out.invoiceNo}, registered ${out.registDate}: ${out.paid ? `paid ${out.paidDate}, receipt ${out.receiptNo}` : "UNPAID"}`,
      ...out.subjects.map((s) => `${s.code}  ${s.credits} (${s.lecture}-${s.lab})  ${s.regStatus}/${s.gradeStatus}  ${s.name}`),
      ...out.fees.map((f) => `${f.name}: ${money(f.amount)}`),
      out.total === null ? "" : `Total: ${money(out.total)} Baht`,
    ]
      .filter(Boolean)
      .join("\n"),
};

export const operations: Operation[] = [semesters, registrationOp, invoicesOp, invoiceDetailOp];
