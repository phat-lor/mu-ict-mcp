import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { OPERATIONS } from "../src/catalog/index.ts";
import { moodleOperation } from "../src/catalog/moodle.ts";
import { Catalog, describe, structuredResult, validate } from "../src/catalog/registry.ts";
import { FUNCTIONS, MoodleGateway, refusal, validateArgs } from "../src/moodle/gateway.ts";

const courseList = "core_course_get_enrolled_courses_by_timeline_classification";
const timeline = "core_calendar_get_action_events_by_timesort";

function mockGateway(handler: (name: string, args: Record<string, unknown>) => unknown) {
  return new MoodleGateway({
    async call<T>(name: string, args = {}) {
      if (name === "core_webservice_get_site_info") {
        return { functions: [courseList, timeline].map(name => ({ name })) } as T;
      }
      return handler(name, args) as T;
    },
  }, { allowWrites: false });
}

test("every curated example validates and every operation has an output schema", () => {
  const ids = new Set<string>();
  for (const op of OPERATIONS) {
    assert.ok(!ids.has(op.id), op.id);
    ids.add(op.id);
    assert.ok(op.id.startsWith(op.platform + "."));
    assert.equal(op.kind, "read");
    assert.ok(op.output && op.docs.length > 200 && op.examples?.length, op.id);
    for (const example of op.examples) validate(op, example);
  }
});

test("schema and runtime agree for arrays, primitive values, null and objects", () => {
  const ajv = new Ajv2020({ strict: false });
  const gateway = mockGateway(() => undefined);
  for (const [name, value] of [
    ["core_course_get_contents", []],
    ["message_popup_get_unread_popup_notification_count", 0],
    ["message_popup_get_unread_popup_notification_count", null],
  ] as const) {
    const op = moodleOperation(name, gateway)!;
    const d = describe(op);
    assert.deepEqual(d.output, op.output);
    assert.ok(ajv.validate(d.structuredOutput!, structuredResult(value)), ajv.errorsText());
    assert.equal(ajv.validate(d.structuredOutput!, value), false);
  }
  const object = { count: 2 };
  assert.equal(structuredResult(object), object);
  assert.equal(describe(OPERATIONS[0]).structuredOutput, OPERATIONS[0].output);
});

test("Moodle catalog read policy and input schemas stay consistent offline", () => {
  for (const [name, fn] of Object.entries(FUNCTIONS)) {
    if (fn.type === "write" || /log.*view|viewed.*event/i.test(fn.description)) assert.ok(refusal(name, false), name);
    assert.doesNotThrow(() => validateArgs(name, {}), name);
  }
  assert.equal(refusal("mod_lesson_get_content_pages_viewed", false), undefined);
});

test("course-list projection supplies the required enddate without mutating callers", async () => {
  const calls: unknown[] = [];
  const gateway = mockGateway((_name, args) => { calls.push(args.requiredfields); return { courses: [] }; });
  const fields = ["id", "shortname"];
  for (const requiredfields of [fields, [...fields, "enddate"], []]) {
    await gateway.call(courseList, { classification: "inprogress", requiredfields });
  }
  assert.deepEqual(fields, ["id", "shortname"]);
  assert.deepEqual(calls, [[...fields, "enddate"], [...fields, "enddate"], []]);
});

test("permission diagnostics preserve explicit calendar scope and never retry another identity", async () => {
  let attempts = 0;
  const gateway = mockGateway((_name, args) => {
    attempts++;
    if (args.userid != null) throw new Error("error/nopermission");
    return { events: [] };
  });
  await assert.rejects(gateway.call(timeline, { userid: 123 }), /nopermission.*omit userid/i);
  assert.equal(attempts, 1);
  assert.deepEqual(await gateway.call(timeline, {}), { events: [] });
  assert.equal(attempts, 2);
});

test("every discoverable input and structured output compiles, every read has a result contract", () => {
  const catalog = new Catalog({ operations: OPERATIONS, enabled: () => true, gateway: mockGateway(() => undefined) });
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  for (const id of catalog.ids()) {
    const d = describe(catalog.get(id));
    assert.doesNotThrow(() => ajv.compile(d.input), id);
    if (d.kind === "read") assert.ok(d.structuredOutput, id);
    if (d.structuredOutput) assert.doesNotThrow(() => ajv.compile(d.structuredOutput!), id);
  }
});
