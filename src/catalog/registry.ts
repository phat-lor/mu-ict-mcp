import { ADVANCED, type AdvancedId } from "../config.ts";
import { checkArgs, FUNCTIONS, refusal, WRITES_DISABLED, type MoodleGateway } from "../moodle/gateway.ts";
import { MOODLE_PREFIX, moodleOperation } from "./moodle.ts";
import type { Operation } from "./types.ts";

/**
 * Every operation the student's settings allow: the curated ones, plus `moodle.<function>`
 * for each function MyCourses grants (fetched once, on first use).
 */
export class Catalog {
  readonly #curated: Map<string, Operation>;
  readonly #enabled: (service: string) => boolean;
  readonly #gateway?: MoodleGateway;
  readonly #off: Set<string>;
  readonly #moodle = new Map<string, Operation | undefined>();

  /**
   * `gateway` is absent when MyCourses is disabled. `advanced` holds the setup switches, keyed
   * by the platform each gates (config.ts ADVANCED); a missing one is on.
   */
  constructor(opts: {
    operations: Operation[];
    enabled: (service: string) => boolean;
    gateway?: MoodleGateway;
    advanced?: Partial<Record<AdvancedId, boolean>>;
  }) {
    this.#curated = new Map();
    for (const op of opts.operations) {
      if (this.#curated.has(op.id)) throw new Error(`Duplicate operation id ${op.id}`);
      if (!op.id.startsWith(`${op.platform}.`) || op.id.startsWith(MOODLE_PREFIX)) throw new Error(`Operation id ${op.id} must start with "${op.platform}." and not "moodle."`);
      this.#curated.set(op.id, op);
    }
    this.#enabled = opts.enabled;
    this.#gateway = opts.gateway;
    this.#off = new Set(Object.entries(opts.advanced ?? {}).flatMap(([id, on]) => (on ? [] : [id])));
  }

  #usable(op: Operation): boolean {
    return !this.#off.has(op.platform) && (op.service === null || this.#enabled(op.service));
  }

  /** The gateway when moodle.* is usable: MyCourses on and the "moodle" switch not off. */
  get #moodleGateway(): MoodleGateway | undefined {
    return this.#off.has("moodle") ? undefined : this.#gateway;
  }

  #switchedOff(id: string, platform: string): Error {
    const label = ADVANCED.find((a) => a.id === platform)?.label ?? platform;
    return new Error(`${id} is turned off in setup (Advanced: "${label}"); the student can turn it on with \`npx mu-ict-mcp setup\`.`);
  }

  #moodleOp(name: string): Operation | undefined {
    if (!this.#moodle.has(name)) this.#moodle.set(name, moodleOperation(name, this.#gateway!));
    return this.#moodle.get(name);
  }

  /** Usable curated operations; no network (resource listing must not sign in). */
  curated(): Operation[] {
    return [...this.#curated.values()].filter((op) => this.#usable(op));
  }

  /**
   * Ids for completion, offline: usable curated ones, and moodle.* for every catalog function
   * the gateway may call (the site's grant is not checked, since fetching it signs in).
   */
  ids(): string[] {
    const moodle = this.#moodleGateway ? Object.keys(FUNCTIONS).filter((name) => !refusal(name, true)).map((name) => MOODLE_PREFIX + name) : [];
    return [...this.curated().map((op) => op.id), ...moodle];
  }

  /**
   * All usable operations. When the Moodle grant cannot be fetched (e.g. sign-in failed), the
   * curated ones are returned with a note saying why moodle.* is missing.
   */
  async list(): Promise<{ operations: Operation[]; note?: string }> {
    const curated = this.curated();
    const gateway = this.#moodleGateway;
    if (!gateway) return { operations: curated };
    try {
      const granted = await gateway.granted();
      return { operations: [...curated, ...granted.flatMap((name) => this.#moodleOp(name) ?? [])] };
    } catch (e) {
      return { operations: curated, note: `moodle.* operations are unavailable: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** The operation, or an Error explaining why there is none. Works offline for moodle.* ids. */
  get(id: string): Operation {
    if (id.startsWith(MOODLE_PREFIX)) {
      if (!this.#gateway) throw new Error(`${id} needs MyCourses, which is turned off; the student can enable it with \`npx mu-ict-mcp setup\`.`);
      if (this.#off.has("moodle")) throw this.#switchedOff(id, "moodle");
      const name = id.slice(MOODLE_PREFIX.length);
      const op = this.#moodleOp(name);
      if (!op) throw new Error(refusal(name, true) ?? `Unknown operation ${id}. Use mu_search.`);
      return op;
    }
    const op = this.#curated.get(id);
    if (!op) throw new Error(`Unknown operation ${id}. Use mu_search to find operation ids.`);
    if (this.#off.has(op.platform)) throw this.#switchedOff(id, op.platform);
    if (!this.#usable(op)) throw new Error(`${id} needs the ${op.service} service, which is turned off; the student can enable it with \`npx mu-ict-mcp setup\`.`);
    return op;
  }
}

/** Why mu_call will not run the operation, or undefined if it will. */
export function callRefusal(op: Operation): string | undefined {
  if (op.kind === "write") return `${op.id} is a write operation: ${WRITES_DISABLED}. Explain the steps so the student can do it on the site.`;
  return undefined;
}

/** Args checked against the operation's input schema (coerced, defaults filled), or an Error. */
export function validate(op: Operation, args: Record<string, unknown>): Record<string, unknown> {
  const checked = checkArgs(op.id, () => op.input, args);
  if ("errors" in checked) {
    const errors = checked.errors.map((line) => patternInWords(op, args, line));
    throw new Error(`Invalid arguments for ${op.id}:\n- ${errors.join("\n- ")}\nSee mu_describe for the input schema.`);
  }
  return checked.args;
}

/** "args.x: must match pattern <regex>" → the value and the argument's description, which lists the accepted forms. */
function patternInWords(op: Operation, args: Record<string, unknown>, line: string): string {
  const name = /^args\.(\w+): must match pattern /.exec(line)?.[1];
  const description = name && (op.input.properties as Record<string, { description?: string }> | undefined)?.[name]?.description;
  return description ? `args.${name}: ${JSON.stringify(args[name])} is not accepted: ${description}` : line;
}

/** MCP structuredContent must be an object. Keep the operation's original JSON schema as output. */
export function structuredResult(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { result: value ?? null };
}

function structuredSchema(output: Record<string, unknown>) {
  if (output.type === "object") return output;
  return { type: "object", properties: { result: output }, required: ["result"], additionalProperties: false };
}

/** What mu_describe returns. */
export function describe(op: Operation) {
  const refused = callRefusal(op);
  return {
    id: op.id,
    title: op.title,
    summary: op.summary,
    kind: op.kind,
    platform: op.platform,
    service: op.service,
    ...(refused && { refused }),
    input: op.input,
    ...(op.output && { output: op.output, structuredOutput: structuredSchema(op.output) }),
    docs: op.docs,
    example: { id: op.id, args: op.examples?.[0] ?? {} },
  };
}

export const OPS_URI = "mu-ict://ops";

/** The describe page as markdown (mu_describe's text and the mu-ict://ops/{id} resource). */
export function describePage(op: Operation): string {
  const d = describe(op);
  const lines = [
    `# ${op.id}: ${op.title}`,
    "",
    op.summary,
    "",
    `**${op.kind}** · platform \`${op.platform}\` · service ${op.service ? `\`${op.service}\`` : "none (public)"}`,
    "",
  ];
  if (d.refused) lines.push(`> mu_call refuses this: ${d.refused}`, "");
  lines.push("The output schema describes the operation value. structuredOutput describes MCP structuredContent, which wraps arrays, scalars and null under result. Text may be a compact summary.", "");
  lines.push(op.docs.trim(), "", "## Input schema", "", "```json", JSON.stringify(op.input), "```", "");
  lines.push("## Example mu_call", "", "```json", JSON.stringify(d.example), "```", "");
  return lines.join("\n");
}

/** Index of operations by platform. */
export function indexPage(ops: Operation[], note?: string): string {
  const lines = ["# MU ICT operations", "", "Find one with `mu_search`, read it with `mu_describe`, run it with `mu_call`."];
  if (note) lines.push("", `> ${note}`);
  const platforms = [...new Set(ops.map((op) => op.platform))].sort((a, b) => Number(a === "moodle") - Number(b === "moodle") || a.localeCompare(b));
  for (const platform of platforms) {
    lines.push("", `## ${platform}`, "");
    for (const op of ops.filter((o) => o.platform === platform)) {
      lines.push(`- [${op.id}](${OPS_URI}/${op.id}) (${op.kind}): ${op.summary}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
