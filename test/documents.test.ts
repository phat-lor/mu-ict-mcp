import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { MuSession } from "../src/auth/sso.ts";
import { documentText } from "../src/catalog/documents.ts";
import { operations } from "../src/catalog/ops/mycourses-pages.ts";
import type { Context } from "../src/catalog/types.ts";

const python = process.platform === "win32" ? "python" : "python3";
const hasPython = spawnSync(python, ["--version"]).status === 0;
function archive(parts: Record<string, string>) {
  const result = spawnSync(python, ["-I", "-S", "-c", `
import sys, json, zipfile, io
out = io.BytesIO()
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for name, body in json.loads(sys.stdin.buffer.read()).items():
        z.writestr(name, body)
sys.stdout.buffer.write(out.getvalue())`], { input: JSON.stringify(parts) });
  assert.equal(result.status, 0);
  return result.stdout;
}

test("binary download keeps original bytes and enforces the byte limit", async t => {
  const origin = "https://example.test";
  const session = new MuSession({ services: [{ name: "mycourses", origin, signInUrl: origin + "/signin" }],
    getCredentials: async () => { throw new Error("unexpected login"); } });
  t.mock.method(globalThis, "fetch", async (url: string) => String(url).endsWith("/signin")
    ? new Response("home") : new Response(new Uint8Array([255, 0, 254, 12])));
  const page = await session.request("mycourses", "/pluginfile.php/example.docx", { binary: true, maxBytes: 3 });
  assert.deepEqual(Array.from(page.bytes!), [255, 0, 254]);
  assert.equal(page.truncated, true);
  assert.equal(page.body, "");
});

test("Office text stays local, skips non-document parts and sorts slides numerically", { skip: !hasPython }, async () => {
  const xml = (value: string) => `<root xmlns:w="urn:test"><w:p><w:t>${value}</w:t></w:p></root>`;
  assert.deepEqual(await documentText("docx", archive({
    "word/document.xml": xml("สวัสดี &amp; ICT"), "word/comments.xml": xml("ignored"),
  })), { text: "สวัสดี & ICT" });
  assert.deepEqual(await documentText("pptx", archive({
    "ppt/slides/slide10.xml": xml("ten"), "ppt/slides/slide2.xml": xml("two"),
  })), { text: "two\nten" });
  for (const body of ["<bad", xml(""), "<!DOCTYPE root>" + xml("no"), "a".repeat(8 * 1024 * 1024 + 1)]) {
    assert.ok("note" in await documentText("docx", archive({ "word/document.xml": body })));
  }
});

test("no binary downloads by default, explicit opt-in still checks format and limits", async () => {
  const op = operations.find(o => o.id === "mycourses.file_text")!;
  const ctx = { session: { service: () => ({ origin: "https://example.test" }) } } as unknown as Context;
  const result = await op.run(ctx, { url: "https://example.test/pluginfile.php/a.pdf", maxChars: 1000 }) as { extracted: boolean };
  assert.equal(result.extracted, false);
  assert.ok("note" in await documentText("pdf", Buffer.from("not PDF")));
  assert.ok("note" in await documentText("pdf", Buffer.alloc(2 * 1024 * 1024 + 1)));
  assert.ok("note" in await documentText("pdf", Buffer.from("%PDF-broken")));
});

test("Poppler extracts a generated PDF with a text layer", { skip: spawnSync("pdftotext", ["-v"]).status !== 0 }, async () => {
  const stream = "BT /F1 18 Tf 40 40 Td (ICT example) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((body, i) => {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  pdf += xref + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
  assert.deepEqual(await documentText("pdf", Buffer.from(pdf)), { text: "ICT example" });
});
