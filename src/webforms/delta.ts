import { WebFormsError } from "./form.ts";

/** The server answered an async postback with an `error` record (e.g. `0|error|500||` for a missing __VIEWSTATE). */
export class AsyncPostbackError extends WebFormsError {
  readonly status: number;
  constructor(status: number, message: string) {
    super(`Async postback failed (${status})${message ? `: ${message}` : ""}`);
    this.status = status;
  }
}

export type DeltaRecord = { type: string; id: string; content: string };

/** An MS AJAX UpdatePanel response (`length|type|id|content|` records). */
export type Delta = {
  /** Refreshed panels by ClientID (e.g. `body_UpdatePanel1`), with their new inner HTML. */
  updatePanels: { id: string; html: string }[];
  /** New values for hidden fields (__VIEWSTATE, __EVENTVALIDATION, …); the next postback must use them. */
  hiddenFields: Record<string, string>;
  /** Absolute URL of a server-side redirect. Never followed here; the caller decides. */
  pageRedirect?: string;
  /** Contents of `scriptStartupBlock` records (e.g. `openModalNotPrescribedPeriod();`). */
  scriptStartupBlocks: string[];
  /** New form action, as sent (relative). */
  formAction?: string;
  /** Every record, for anything not summarised above. */
  records: DeltaRecord[];
};

/**
 * Parse an async postback response. `length` counts UTF-16 code units of `content`, the way
 * the server (.NET) and the browser (JS) both measure strings, so Thai text needs no special care
 * once the body is decoded. Throws AsyncPostbackError for an `error` record and WebFormsError
 * when the text is not a delta (e.g. a full HTML page).
 */
export function parseDelta(text: string, pageUrl: string): Delta {
  if (!/^\d+\|#\|/.test(text)) throw new WebFormsError("Response is not an async postback delta (expected `1|#||4|…`)");
  const records: DeltaRecord[] = [];
  let i = 0;
  const field = () => {
    const end = text.indexOf("|", i);
    if (end < 0) throw new WebFormsError(`Malformed async postback response at offset ${i}`);
    const value = text.slice(i, end);
    i = end + 1;
    return value;
  };
  while (i < text.length) {
    const lengthText = field();
    if (!/^\d+$/.test(lengthText)) throw new WebFormsError(`Malformed async postback response at offset ${i}`);
    const length = Number(lengthText);
    const type = field();
    const id = field();
    const content = text.slice(i, i + length);
    i += length;
    if (content.length !== length || text[i] !== "|") {
      throw new WebFormsError(`Malformed async postback response: ${type} record ${id} is not ${length} characters long`);
    }
    i++;
    records.push({ type, id, content });
  }

  const delta: Delta = { updatePanels: [], hiddenFields: {}, scriptStartupBlocks: [], records };
  for (const r of records) {
    if (r.type === "error") throw new AsyncPostbackError(Number(r.id), r.content);
    if (r.type === "updatePanel") delta.updatePanels.push({ id: r.id, html: r.content });
    else if (r.type === "hiddenField") delta.hiddenFields[r.id] = r.content;
    else if (r.type === "pageRedirect") delta.pageRedirect = new URL(decodeURIComponent(r.content), pageUrl).href;
    else if (r.type === "scriptStartupBlock") delta.scriptStartupBlocks.push(r.content);
    else if (r.type === "formAction") delta.formAction = r.content;
  }
  return delta;
}
