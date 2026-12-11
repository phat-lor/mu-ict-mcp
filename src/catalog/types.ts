import type { MuSession, Page } from "../auth/sso.ts";
import type { Config } from "../config.ts";
import type { MoodleCaller } from "../moodle/gateway.ts";
import type { FormState } from "../webforms/form.ts";
import type { PostbackOptions, PostbackResult } from "../webforms/postback.ts";

/** A JSON Schema object (draft 2020-12 subset that Ajv 8 compiles; `format` is not enforced). */
export type JsonSchema = Record<string, unknown>;

/** What an operation's `run` gets. One context is made per mu_call. */
export type Context = {
  /** The student's signed-in session: `session.request(service, path, init)` fetches a page of a service. */
  session: MuSession;
  /** Raw Moodle REST client with the student's token (no gateway refusals: call read functions only). */
  moodle: MoodleCaller;
  config: Config;
  /** WebForms helpers bound to the session (see src/webforms). */
  webforms: {
    readForm(page: Page): FormState;
    postback(service: string, form: FormState, opts: PostbackOptions): Promise<PostbackResult>;
  };
  /** Per-call memo: the first caller for a key runs `load`, later callers share its promise. */
  cache<T>(key: string, load: () => Promise<T>): Promise<T>;
};

/**
 * One thing an agent can do, found with mu_search, explained by mu_describe, run by mu_call.
 * Each catalog module exports `operations: Operation[]`; index.ts lists which module holds which platform.
 */
export type Operation<A extends Record<string, unknown> = Record<string, any>> = {
  /** `<platform>.<name>`, e.g. `portal.timetable`, `mycourses.attendance`, `moodle.mod_assign_get_assignments`. */
  id: string;
  platform: string;
  /** SERVICES name the operation signs in to, or null for public data. */
  service: string | null;
  title: string;
  /** One line: the question it answers. */
  summary: string;
  kind: "read" | "write";
  /** JSON Schema of the args object (type "object"). Args are validated with Ajv (coercion, defaults) before `run`. */
  input: JsonSchema;
  /** JSON Schema of the result, when known. */
  output?: JsonSchema;
  /** Markdown: what it returns, how to read it, gotchas, related operations, an example. */
  docs: string;
  /** Example args objects; the first is shown by mu_describe. */
  examples?: A[];
  /** Fetch and return JSON. Throw an Error with a readable message on failure (signed out, not found, …). */
  run(ctx: Context, args: A): Promise<unknown>;
  /** Compact text for clients that show only text; defaults to JSON. */
  text?(result: any): string;
};
