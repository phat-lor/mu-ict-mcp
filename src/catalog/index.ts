import { operations as mycourses } from "./mycourses.ts";
import { operations as cesSubsel } from "./ops/ces-subsel.ts";
import { operations as portal } from "./ops/portal.ts";
import { operations as academic } from "./ops/academic.ts";
import { operations as myprofile } from "./ops/myprofile.ts";
import { operations as mycoursesPages } from "./ops/mycourses-pages.ts";
import { operations as publicOps } from "./ops/public.ts";
import type { Operation } from "./types.ts";

// Curated operations. Modules group platforms that share a site's helpers, so a module is not
// always one platform:
//   mycourses.ts            mycourses.courses, mycourses.attendance (Moodle course list, attendance page)
//   ops/mycourses-pages.ts  the other mycourses.* operations (custom MyCourses pages, cached course list)
//   ops/ces-subsel.ts       ces.*, subjectselection.* (one WebForms page each, shared sign-in retry)
//   ops/portal.ts           portal.*
//   ops/academic.ts         eregistration.*, epayment.* (shared semester pickers and slips)
//   ops/myprofile.ts        myprofile.*
//   ops/public.ts           public.* (no sign-in; shared fetch, cache and www throttle)
// Moodle functions become moodle.* operations at run time (moodle.ts, registry.ts).
//
// Adding an operation: put it in the module that already holds its platform (a new module only for
// a new platform, then list it below); give it an id `<platform>.<name>`, an input schema with
// examples, an output schema (z.toJSONSchema of the zod type the run returns), docs over 200
// characters, and kind "read"; reuse html.ts, course.ts and semester.ts helpers. Tests: run() offline
// through a fake session in that module's test file, which checks every result against the output
// schema (test/output-schema.ts); test/catalog-wellformed.test.ts checks the rest.
export const OPERATIONS: Operation[] = [...mycourses, ...cesSubsel, ...portal, ...academic, ...myprofile, ...mycoursesPages, ...publicOps];
