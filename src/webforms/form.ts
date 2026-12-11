import type { Document, Element } from "domhandler";
import { Element as DomElement } from "domhandler";
import { appendChild, findAll, findOne, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import type { Page } from "../auth/sso.ts";
import type { Delta } from "./delta.ts";

export class WebFormsError extends Error {}

/** The server form of an ASP.NET WebForms page, as a browser would submit it. */
export type FormState = {
  /** URL of the page the form came from. */
  url: string;
  /** Form action resolved against the page URL. */
  action: string;
  /** Successful controls in document order (submit buttons excluded). */
  fields: [string, string][];
  /** Enabled submit buttons (`<input type=submit>`, `<button>` of type submit): name → value. */
  buttons: Record<string, string>;
  /** ScriptManager UniqueID from `PageRequestManager._initialize`, when the page has one. */
  scriptManager?: string;
  /** UpdatePanel UniqueIDs (e.g. `ctl00$body$UpdatePanel1`) from `PageRequestManager._initialize`. */
  updatePanels: string[];
  /** The parsed page, kept so an async delta can be applied to it like the browser does. */
  doc: Document;
};

const PRM_INIT = /PageRequestManager\._initialize\(\s*'([^']*)'\s*,\s*'[^']*'\s*,\s*\[([^\]]*)\]/;

/** Read the WebForms form (the one carrying `__VIEWSTATE`) from a page. */
export function readForm(page: Page): FormState {
  return formFromDoc(parseDocument(page.body, { decodeEntities: true }), page.url);
}

/**
 * The form after an async postback: updated panels replace their element's content and
 * hidden fields are set (or added), as MicrosoftAjaxWebForms does in the browser DOM.
 */
export function applyDelta(state: FormState, delta: Delta): FormState {
  const doc = state.doc.cloneNode(true);
  const form = mainForm(doc);
  for (const panel of delta.updatePanels) {
    const el = findOne((e) => e.attribs.id === panel.id, doc.children);
    if (!el) throw new WebFormsError(`Delta updates panel ${panel.id}, which is not on the page`);
    el.children = [];
    for (const child of [...parseDocument(panel.html, { decodeEntities: true }).children]) appendChild(el, child);
  }
  for (const [id, value] of Object.entries(delta.hiddenFields)) {
    const el = findOne((e) => e.attribs.id === id, form.children);
    if (el) el.attribs.value = value;
    else appendChild(form, new DomElement("input", { type: "hidden", name: id, id, value }));
  }
  if (delta.formAction !== undefined) form.attribs.action = delta.formAction;
  return formFromDoc(doc, state.url);
}

function mainForm(doc: Document): Element {
  const form = findOne(
    (e) => e.name === "form" && findOne((i) => i.name === "input" && i.attribs.name === "__VIEWSTATE", e.children) !== null,
    doc.children,
  );
  if (!form) throw new WebFormsError("No WebForms form (with __VIEWSTATE) on the page");
  return form;
}

function formFromDoc(doc: Document, url: string): FormState {
  const form = mainForm(doc);
  const fields: [string, string][] = [];
  const buttons: Record<string, string> = {};
  const controls = findAll((e) => e.name === "input" || e.name === "select" || e.name === "textarea" || e.name === "button", form.children);
  for (const el of controls) {
    const { name } = el.attribs;
    if (!name || "disabled" in el.attribs) continue;
    if (el.name === "button") {
      if ((el.attribs.type?.toLowerCase() ?? "submit") === "submit") buttons[name] = el.attribs.value ?? "";
    } else if (el.name === "textarea") {
      // The parser keeps the newline right after <textarea>, which browsers drop; submissions use CRLF.
      fields.push([name, textContent(el).replace(/^\r?\n/, "").replace(/\r?\n/g, "\r\n")]);
    } else if (el.name === "select") {
      for (const value of selectedValues(el)) fields.push([name, value]);
    } else {
      const type = el.attribs.type?.toLowerCase() ?? "text";
      if (type === "submit") buttons[name] = el.attribs.value ?? "";
      else if (type === "checkbox" || type === "radio") {
        if ("checked" in el.attribs) fields.push([name, el.attribs.value ?? "on"]);
      } else if (type !== "button" && type !== "reset" && type !== "image" && type !== "file") {
        fields.push([name, el.attribs.value ?? ""]);
      }
    }
  }

  const script = findAll((e) => e.name === "script", doc.children)
    .map((s) => PRM_INIT.exec(textContent(s)))
    .find((m) => m !== null);
  // Panel list alternates UniqueID (prefixed 't'/'f' for ChildrenAsTriggers) and ClientID.
  const panelArgs = script ? [...script[2].matchAll(/'([^']*)'/g)].map((m) => m[1]) : [];
  return {
    url,
    action: new URL(form.attribs.action || url, url).href,
    fields,
    buttons,
    scriptManager: script?.[1],
    updatePanels: panelArgs.filter((_, i) => i % 2 === 0).map((id) => id.slice(1)),
    doc,
  };
}

/** Values a browser submits for a <select>: selected enabled options, or the first enabled one for a single select. */
function selectedValues(select: Element): string[] {
  const options = findAll((e) => e.name === "option", select.children);
  const value = (o: Element) => o.attribs.value ?? textContent(o).replace(/\s+/g, " ").trim();
  if ("multiple" in select.attribs) return options.filter((o) => "selected" in o.attribs && !("disabled" in o.attribs)).map(value);
  const chosen = options.findLast((o) => "selected" in o.attribs) ?? options.find((o) => !("disabled" in o.attribs));
  return chosen && !("disabled" in chosen.attribs) ? [value(chosen)] : [];
}
