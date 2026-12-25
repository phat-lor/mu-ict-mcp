import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import catalog from "./functions.json" with { type: "json" };

/** A JSON Schema node as generated from Moodle's external_description (see scripts/moodle-schemas). */
export type Schema = {
  type?: string | string[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  default?: unknown;
  "x-moodle-param"?: string;
  "x-default"?: string;
};

export type MoodleFunction = {
  description: string;
  type: "read" | "write";
  ajax: boolean;
  loginrequired: boolean;
  readonlysession: boolean;
  capabilities: string;
  params: Schema;
  returns: Schema | null;
};

export const RELEASE: string = catalog.release;
export const FUNCTIONS = Object.fromEntries(
  Object.entries(catalog.functions as unknown as Record<string, MoodleFunction>).map(([name, fn]) => [
    name,
    { ...fn, returns: fn.returns && stringRequired(fn.returns) },
  ]),
);

/**
 * dump.php writes PHP's integer keys of a `required` list as numbers (`"required": [1, 2, 3]` in
 * core_message_get_conversation_counts); JSON Schema needs strings.
 */
function stringRequired(schema: Schema): Schema {
  const out: Schema = { ...schema };
  if (out.required) out.required = out.required.map(String);
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, stringRequired(v)]));
  if (out.items) out.items = stringRequired(out.items);
  return out;
}

/** What the gateway needs from Moodle: a REST call with the session's token. */
export type MoodleCaller = { call<T = unknown>(wsfunction: string, args?: Record<string, unknown>): Promise<T> };

export const WRITES_DISABLED =
  "writes are not enabled in this release; do it on the MyCourses website instead";

/**
 * Functions the gateway never calls whatever their catalog type: writes Moodle labels "read",
 * calls that expose or mint credentials (they would land in the agent's transcript), and the
 * batch caller that would run other functions past these checks.
 */
export const NEVER_CALLED: Record<string, string> = {
  core_course_set_favourite_courses: "it changes the student's starred courses (a write that Moodle types as read)",
  mod_quiz_get_attempt_data: "it opens a page of a quiz attempt and moves an in-progress attempt's current page",
  tool_mobile_get_tokens_for_qr_login: "it mints a new web-service token and private token",
  tool_mobile_get_autologin_key: "it creates an auto-login key for the student's account",
  core_calendar_get_calendar_export_token: "it returns the student's calendar export token",
  mod_lti_get_tool_launch_data: "it returns signed LTI launch credentials",
  tool_mobile_call_external_functions: "it runs other functions without the gateway's checks",
  tool_mobile_get_content: "it runs any plugin's mobile output method with free-form args, past the gateway's checks",
  core_h5p_get_trusted_h5p_file: "it deploys the H5P package on the site",
};

/**
 * Why a function may never be called through the gateway, or undefined if it may.
 * Checked without the network, before argument validation.
 */
export function refusal(name: string, allowWrites: boolean): string | undefined {
  const fn = FUNCTIONS[name];
  if (!Object.hasOwn(FUNCTIONS, name)) {
    return `${name} is not in the Moodle ${RELEASE} function catalog (unknown, or a plugin function without a schema). Use mu_search.`;
  }
  if (Object.hasOwn(NEVER_CALLED, name)) return `${name} is refused: ${NEVER_CALLED[name]}.`;
  if (/_view_/.test(name) || /^core_competency_.*_viewed(?:_|$)/.test(name)) {
    return `${name} is refused: these functions log a view and can mark activities complete.`;
  }
  if (/^core_message_send_/.test(name)) return `${name} is refused: the gateway never sends messages.`;
  if (fn.type === "write" && !allowWrites) return `${name} is a write function: ${WRITES_DISABLED}.`;
  return undefined;
}

// `format` is not enforced: operation schemas may use it as documentation (e.g. "date").
const ajv = new Ajv({ allErrors: true, coerceTypes: true, useDefaults: true, allowUnionTypes: true, validateFormats: false });
ajv.addVocabulary(["x-moodle-param", "x-default"]);
const validators = new Map<string, ValidateFunction>();

/** Moodle writes an empty PHP array as the default of some object params; as JSON that is `{}`. */
export function fixObjectDefaults(schema: Schema): Schema {
  const out: Schema = { ...schema };
  if (out.type === "object" && Array.isArray(out.default) && out.default.length === 0) out.default = {};
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, fixObjectDefaults(v)]));
  if (out.items) out.items = fixObjectDefaults(out.items);
  return out;
}

/**
 * Check args against the function's params schema, coercing "5" → 5 and "true" → true and
 * filling Moodle's defaults. Returns the cleaned args or readable error lines.
 */
export function validateArgs(name: string, args: Record<string, unknown>): { args: Record<string, unknown> } | { errors: string[] } {
  return checkArgs(`moodle.${name}`, () => fixObjectDefaults(FUNCTIONS[name].params), args);
}

/**
 * Validate args against a JSON Schema compiled once per `key`, with the same coercion and
 * defaults as Moodle calls. The args are copied, never changed in place.
 */
export function checkArgs(
  key: string,
  schema: () => object,
  args: Record<string, unknown>,
): { args: Record<string, unknown> } | { errors: string[] } {
  let validate = validators.get(key);
  if (!validate) {
    validate = ajv.compile(schema());
    validators.set(key, validate);
  }
  const copy = structuredClone(args);
  if (validate(copy)) return { args: copy };
  return { errors: (validate.errors ?? []).map(errorLine) };
}

function errorLine(e: ErrorObject): string {
  const at = e.instancePath ? `args${e.instancePath.replaceAll("/", ".")}` : "args";
  if (e.keyword === "additionalProperties") return `${at}: unknown parameter "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  if (e.keyword === "required") return `${at}: missing required parameter "${(e.params as { missingProperty: string }).missingProperty}"`;
  return `${at}: ${e.message}`;
}

/** Required fields only, with a placeholder per type: enough to show the shape of a call. */
export function exampleArgs(schema: Schema): unknown {
  const types = typeList(schema);
  if (types.includes("object")) {
    return Object.fromEntries((schema.required ?? []).map((k) => [k, exampleArgs(schema.properties![k])]));
  }
  if (types.includes("array")) return schema.items ? [exampleArgs(schema.items)] : [];
  if (types.includes("integer") || types.includes("number")) return 0;
  if (types.includes("boolean")) return false;
  return `<${schema["x-moodle-param"] ?? "string"}>`;
}

function typeList(schema: Schema): string[] {
  return ([] as string[]).concat(schema.type ?? []).filter((t) => t !== "null");
}

/** Short type label: `integer (int)`, `object[]`, `string (alphanumext)[]`. */
function typeLabel(schema: Schema): string {
  const types = typeList(schema);
  if (types.includes("array")) return schema.items ? `${typeLabel(schema.items)}[]` : "array";
  const base = types.join(" | ") || "any";
  const param = schema["x-moodle-param"];
  return param && param !== base ? `${base} (${param})` : base;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Moodle component of a function: `core_course`, `mod_assign`, `block_starredcourses`. */
export function component(name: string): string {
  return name.split("_").slice(0, 2).join("_");
}

const COURSE_LIST = "core_course_get_enrolled_courses_by_timeline_classification";
const ACTION_EVENTS = "core_calendar_get_action_events_by_timesort";

/** Markdown reference for one catalog function: description, parameters and returns. */
export function functionDocs(name: string): string {
  const fn = FUNCTIONS[name];
  const lines = [
    `Moodle web-service function \`${name}\` (**${fn.type}**) · component \`${component(name)}\` · Moodle ${RELEASE}${fn.ajax ? " · also callable over AJAX" : ""}`,
    "",
    fn.description.trim() || "(no description)",
    "",
  ];
  if (name === COURSE_LIST) lines.push("MyCourses requires enddate for partial field selections. It is included automatically. An empty selection requests all fields.", "");
  if (name === ACTION_EVENTS) lines.push("Omit userid for your own events. Explicit user IDs may require additional permissions, even for yourself.", "");
  if (fn.capabilities) lines.push(`Capabilities checked: ${fn.capabilities}`, "");
  lines.push("## Parameters", "");
  const rows = paramRows(fn.params, "");
  if (rows.length) {
    lines.push("| Name | Type | Required | Default | Description |", "|---|---|---|---|---|", ...rows);
  } else {
    lines.push("None.");
  }
  lines.push("", "## Returns", "");
  lines.push(fn.returns ? outline(fn.returns, "", 0).join("\n") || `- ${typeLabel(fn.returns)}` : "Nothing (null).");
  return lines.join("\n");
}

function paramRows(schema: Schema, prefix: string): string[] {
  const rows: string[] = [];
  const required = new Set(schema.required ?? []);
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    const path = prefix + key;
    const def = child["x-default"] ?? ("default" in child ? JSON.stringify(child.default) : "");
    rows.push(`| \`${path}\` | ${typeLabel(child)} | ${required.has(key) ? "yes" : "no"} | ${cell(def)} | ${cell(child.description ?? "")} |`);
    rows.push(...nested(child, path));
  }
  return rows;
}

function nested(schema: Schema, path: string): string[] {
  if (schema.properties) return paramRows(schema, `${path}.`);
  if (schema.items) return nested(schema.items, `${path}[]`);
  return [];
}

function cell(text: string): string {
  return text.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();
}

function outline(schema: Schema, key: string, depth: number): string[] {
  const pad = "  ".repeat(depth);
  const desc = schema.description ? ` — ${oneLine(schema.description)}` : "";
  const self = key ? [`${pad}- \`${key}\`: ${typeLabel(schema)}${desc}`] : [];
  const inner = depth + (key ? 1 : 0);
  const body = schema.properties ?? schema.items?.properties;
  const children = body ? Object.entries(body).flatMap(([k, v]) => outline(v, k, inner)) : [];
  return [...self, ...children];
}

/**
 * Checked calls to one student's Moodle: refusals, argument validation and the site's grant.
 * `allowWrites` is the hook for a future setup option; nothing turns it on yet.
 */
export class MoodleGateway {
  readonly #moodle: MoodleCaller;
  readonly allowWrites: boolean;
  #granted?: Promise<string[]>;

  constructor(moodle: MoodleCaller, opts: { allowWrites: boolean }) {
    this.#moodle = moodle;
    this.allowWrites = opts.allowWrites;
  }

  /** Functions the site grants this token (core_webservice_get_site_info), fetched once. */
  granted(): Promise<string[]> {
    if (!this.#granted) {
      this.#granted = this.#moodle
        .call<{ functions: { name: string }[] }>("core_webservice_get_site_info")
        .then((info) => info.functions.map((f) => f.name).sort());
      this.#granted.catch(() => (this.#granted = undefined));
    }
    return this.#granted;
  }

  /** Refuse, validate, check the grant, then call. Throws with a readable message on refusal. */
  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const why = refusal(name, this.allowWrites);
    if (why) throw new Error(why);
    const checked = validateArgs(name, args);
    if ("errors" in checked) throw new Error(`Invalid arguments for ${name}:\n- ${checked.errors.join("\n- ")}`);
    if (!(await this.granted()).includes(name)) throw new Error(`${name} is not granted to the student's mobile-app token on this site.`);
    const fields = checked.args.requiredfields;
    if (name === COURSE_LIST && Array.isArray(fields) && fields.length && !fields.includes("enddate")) {
      fields.push("enddate");
    }
    try {
      return await this.#moodle.call(name, checked.args);
    } catch (error) {
      if (name === ACTION_EVENTS && checked.args.userid != null && error instanceof Error && /nopermission/i.test(error.message)) {
        throw new Error(error.message + ". For your own calendar, omit userid. Explicit IDs can require additional permissions.", { cause: error });
      }
      throw error;
    }
  }
}
