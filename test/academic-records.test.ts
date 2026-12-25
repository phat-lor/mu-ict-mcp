import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDocument } from "htmlparser2";
import { operations, parseEregMain, parseEregSlip } from "../src/catalog/ops/academic.ts";
import { examEmptyReason, filterSessions } from "../src/catalog/ops/myprofile.ts";

function grid(amounts: string[]) {
  const columns = ["Semester", "Invoice No", "R. Type", "Register Date", "Amount", "Paid Date", "Receipt No", "Register Status", "Detail"];
  return parseDocument(`<select id="body_ddlSemester"><option value="692" selected>2/2026</option></select>
    <table id="body_grvInvTrans"><tr>${columns.map(x => "<th>" + x + "</th>").join("")}</tr>
    ${amounts.map((amount, i) => `<tr><td>2/2026</td><td>fixture-${i}</td><td>Normal</td><td>22/12/2026</td>
      <td>${amount}</td><td></td><td></td><td></td><td><a href="javascript:__doPostBack('row$btnViewDetail','')">Detail</a></td></tr>`).join("")}</table>`);
}

test("masked registration amounts preserve surrounding records, zero and the text distinction", () => {
  const { transactions } = parseEregMain(grid(["X.XX", "0.00", "1,234.50"]));
  assert.deepEqual(transactions.map(t => t.amount), [null, 0, 1234.5]);
  const op = operations.find(o => o.id === "eregistration.registration")!;
  const text = op.text!({ semester: { label: "2/2026", code: "692" }, transactions, enrolled: true, courses: [], credits: { registered: 0 } });
  assert.match(text, /fixture-0.*amount unavailable/);
  assert.doesNotMatch(text, /fixture-0.*(?:nothing to pay|unpaid)/);
  assert.match(text, /fixture-1.*nothing to pay/);
  for (const bad of ["", "unreadable", "X.XX0"]) assert.throws(() => parseEregMain(grid([bad])), /Unexpected amount/);
});

test("an empty schedule can coexist with a GradeView badge and separate registration history", () => {
  const gradeView = { semesters: [{ state: "status_badge", code: "691", label: "1/2026", status: "Academic Leave" }] };
  const result = examEmptyReason(gradeView as Parameters<typeof examEmptyReason>[0], "2026-09-15");
  assert.equal(result.status, "Academic Leave");
  assert.match(result.text, /e-Registration/);
  assert.doesNotMatch(result.text, /no registered courses|no exams this semester/);
  assert.equal(examEmptyReason(null, "2026-09-15").code, "no_rows");
});

test("reject impossible and backwards class-session windows, allow equal endpoints", () => {
  for (const from of ["2026-02-29", "2027-02-30", "2026-13-01"]) {
    assert.throws(() => filterSessions([], { from }), /from/);
  }
  assert.throws(() => filterSessions([], { to: "2026-04-31" }), /to/);
  assert.throws(() => filterSessions([], { from: "2026-11-03", to: "2026-11-02" }), /from.*to/);
  assert.equal(filterSessions([], { from: "2028-02-29", to: "2028-02-29" }).total, 0);
});

test("masked fee and total on a registration slip leave subjects readable", () => {
  const slip = parseEregSlip({ url: "https://example.test/", status: 200, body: `
    <span id="body_lblInvoiceNo">fixture</span>
    <table id="body_gvSubjectSlip"><tr><th>Subject Code</th><th>Subject Name</th><th>Credit</th><th>R*</th><th>G*</th><th>Repeat</th></tr>
    <tr><td>ITCS214</td><td>Example</td><td>3 (3-0)</td><td>N</td><td>N</td><td></td></tr></table>
    <table id="body_gvInvoiceSlip"><tr><th>Fee Name</th><th>Amount</th></tr>
    <tr><td>Tuition</td><td>X.XX</td></tr><tr><td>Total</td><td>X.XX</td></tr></table>` });
  assert.equal(slip.subjects[0].code, "ITCS214");
  assert.equal(slip.fees[0].amount, null);
  assert.equal(slip.total, null);
});
