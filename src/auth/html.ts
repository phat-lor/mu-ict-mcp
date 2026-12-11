import { Parser } from "htmlparser2";

export type HtmlForm = {
  action: string; // absolute URL
  method: "get" | "post";
  inputs: Record<string, string>;
};

/** Forms on a page, with action resolved against the page URL. Values are HTML-decoded. */
export function parseForms(html: string, pageUrl: string): HtmlForm[] {
  const forms: HtmlForm[] = [];
  let current: HtmlForm | undefined;
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name === "form") {
          current = {
            action: new URL(attrs.action || pageUrl, pageUrl).href,
            method: attrs.method?.toLowerCase() === "post" ? "post" : "get",
            inputs: {},
          };
          forms.push(current);
        } else if (name === "input" && current && attrs.name) {
          const type = attrs.type?.toLowerCase();
          if ((type === "checkbox" || type === "radio") && !("checked" in attrs)) return;
          current.inputs[attrs.name] = attrs.value ?? "";
        }
      },
      onclosetag(name) {
        if (name === "form") current = undefined;
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return forms;
}

/** Visible text of a page (scripts and styles dropped), with whitespace collapsed. */
export function pageText(html: string): string {
  const chunks: string[] = [];
  let skipDepth = 0;
  const parser = new Parser(
    {
      onopentag(name) {
        if (name === "script" || name === "style") skipDepth++;
      },
      onclosetag(name) {
        if (name === "script" || name === "style") skipDepth--;
        if (/^(p|div|tr|li|br|h\d|table|section)$/.test(name)) chunks.push("\n");
      },
      ontext(text) {
        if (skipDepth === 0) chunks.push(text);
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return chunks.join(" ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

/** Text of the element with the given id (AD FS puts login errors in #errorText). */
export function elementText(html: string, id: string): string {
  let depth = 0;
  let text = "";
  const parser = new Parser(
    {
      onopentag(_name, attrs) {
        if (depth > 0) depth++;
        else if (attrs.id === id) depth = 1;
      },
      onclosetag() {
        if (depth > 0) depth--;
      },
      ontext(t) {
        if (depth > 0) text += t;
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return text.replace(/\s+/g, " ").trim();
}
