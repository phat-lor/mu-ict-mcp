import { isSignOutUrl, type MuSession, type Page } from "../auth/sso.ts";
import { parseDelta, type Delta } from "./delta.ts";
import { applyDelta, readForm, WebFormsError, type FormState } from "./form.ts";

export type PostbackOptions = (
  | { /** `__doPostBack(target, argument)` */ target: string; argument?: string }
  | { /** Name of a submit button rendered in the form. */ button: string }
) & {
  /** Values to set before posting; `null` removes the field (e.g. an unchecked checkbox). */
  fields?: Record<string, string | null>;
  /** Post asynchronously through this UpdatePanel (UniqueID, e.g. `ctl00$body$UpdatePanel1`). */
  async?: { panel: string };
};

/** The control is a sign-out or write control that the gateway must never post. */
export class RefusedControlError extends WebFormsError {}

/**
 * The service answered as signed out. The session has signed in to it again; the form the
 * postback used belongs to the ended app session, so GET the page again for a fresh one.
 */
export class SignedOutError extends WebFormsError {}

// Matched against the control ID, the last `$` segment of a UniqueID.
const SIGN_OUT_CONTROL = /log_?out|sign_?out/i;
// Write controls (e-Reg, e-Pay, myprofile, CES, Subject Selection). Refused until a
// confirmed write tool exists.
const WRITE_CONTROLS = new Set([
  // e-Registration
  "btnNormalRegis", "btnAddDropWithdraw", "btnConfirmAddDropWithdraw", "btnLeave", "btnSaveLeave", "btnMaintain",
  "btnSaveMaintain", "btnTempSlip", "btnPrintReceipt", "btnConfirmCancel", "btnConfirmEdit", "btnBackToMain",
  // e-Payment (btnPrintReceipt above)
  "btnPaid", "btnQRCode", "timeInquiry", "btnRefresh",
  // myprofile, CES, Subject Selection
  "lkbConfirmUpload", "lkbLearningEval", "lkbEvaluate", "btnStartSelection",
]);
// Where a signed-out WebForms app sends the browser, and global sign-out URLs.
function isSignedOutUrl(url: string): boolean {
  const u = new URL(url);
  return /\/Default\.aspx$/i.test(u.pathname) || isSignOutUrl(u);
}

function refuseControl(name: string): void {
  const id = name.slice(name.lastIndexOf("$") + 1);
  if (SIGN_OUT_CONTROL.test(id) || WRITE_CONTROLS.has(id)) {
    throw new RefusedControlError(`Refusing to post ${name}: sign-out and write controls are never automated`);
  }
}

async function signedOut(session: MuSession, service: string, page: Page, url: string): Promise<never> {
  await session.resignIn(service, page); // only replaces the app session this answer came from
  throw new SignedOutError(`${service}: the app session had ended (sent to ${new URL(url).pathname}); signed in again, load the page again`);
}

export type PostbackResult =
  /** Full postback: the resulting page (after any 302) and its form, if it has one. */
  | { kind: "page"; page: Page; form?: FormState }
  /** Async postback: the delta, and the updated form unless the server redirected. */
  | { kind: "delta"; page: Page; delta: Delta; form?: FormState };

/**
 * Post a WebForms form back like the browser would, through the session (sign-in, the
 * service's cookie jar and the sign-out URL guard apply). Only targets and buttons rendered
 * on the page should be used: event validation rejects anything else. Sign-out and write
 * controls are refused (RefusedControlError); a signed-out answer throws SignedOutError.
 */
export async function postback(session: MuSession, service: string, form: FormState, opts: PostbackOptions): Promise<PostbackResult> {
  const set = new Map<string, string | null>(Object.entries(opts.fields ?? {}));
  refuseControl("button" in opts ? opts.button : opts.target);
  for (const [name, value] of set) if (value !== null) refuseControl(name);
  let target: string;
  if ("button" in opts) {
    if (!(opts.button in form.buttons)) throw new WebFormsError(`No enabled submit button ${opts.button} on the page`);
    target = opts.button;
    set.set("__EVENTTARGET", "").set("__EVENTARGUMENT", "");
  } else {
    target = opts.target;
    set.set("__EVENTTARGET", opts.target).set("__EVENTARGUMENT", opts.argument ?? "");
  }

  const fields = form.fields.filter(([name]) => !set.has(name));
  for (const [name, value] of set) if (value !== null) fields.push([name, value]);
  if ("button" in opts) fields.push([opts.button, form.buttons[opts.button]]);

  if (!opts.async) {
    const page = await session.request(service, form.action, { form: fields });
    if (isSignedOutUrl(page.url)) return signedOut(session, service, page, page.url);
    let next: FormState | undefined;
    try {
      next = readForm(page);
    } catch (err) {
      if (!(err instanceof WebFormsError)) throw err; // a page without a WebForms form has no next state
    }
    return { kind: "page", page, form: next };
  }

  const { panel } = opts.async;
  if (!form.scriptManager) throw new WebFormsError("The page has no ScriptManager; use a full postback");
  if (!form.updatePanels.includes(panel)) throw new WebFormsError(`No UpdatePanel ${panel} on the page`);
  const page = await session.request(service, form.action, {
    form: [[form.scriptManager, `${panel}|${target}`], ...fields, ["__ASYNCPOST", "true"]],
    headers: { "X-MicrosoftAjax": "Delta=true", "X-Requested-With": "XMLHttpRequest" },
  });
  const delta = parseDelta(page.body, page.url);
  // Never hand these to the caller: a signed-in GET of Default.aspx ends the app session.
  if (delta.pageRedirect && isSignedOutUrl(delta.pageRedirect)) {
    return signedOut(session, service, page, delta.pageRedirect);
  }
  return { kind: "delta", page, delta, form: delta.pageRedirect ? undefined : applyDelta(form, delta) };
}
