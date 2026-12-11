// Keeps the functions of Moodle's official mobile service (the ones a mobile-app token can call) from a
// dump.php export and writes them compactly. Usage: node compact.ts <dump.json> <out.json>
import { readFileSync, writeFileSync } from "node:fs";

type Fn = { mobile: boolean } & Record<string, unknown>;
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Usage: node compact.ts <dump.json> <out.json>");

const dump = JSON.parse(readFileSync(input, "utf8")) as { release: string; version: string; functions: Record<string, Fn>; errors: Record<string, string> };
if (Object.keys(dump.errors).length) throw new Error(`dump.php reported errors: ${JSON.stringify(dump.errors)}`);

const functions = Object.fromEntries(
  Object.entries(dump.functions)
    .filter(([, f]) => f.mobile)
    .map(([name, { mobile: _mobile, ...rest }]) => [name, rest]),
);
writeFileSync(output, JSON.stringify({ release: dump.release, version: dump.version, functions }) + "\n");
console.log(`${Object.keys(functions).length} mobile-service functions from Moodle ${dump.release} → ${output}`);
