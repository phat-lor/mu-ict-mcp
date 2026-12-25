// Preloaded only into the child CLI in scripts/e2e/stdio.mjs. No network fallback.
import { createHash } from "node:crypto";
import { teachingSemester } from "../../dist/catalog/semester.js";
import { SERVICES, STATUS_PROBES } from "../../dist/auth/services.js";

const json = data => Response.json(data);
const html = body => new Response(body, { headers: { "content-type": "text/html" } });
const courseList = "core_course_get_enrolled_courses_by_timeline_classification";
const timeline = "core_calendar_get_action_events_by_timesort";
const count = "message_popup_get_unread_popup_notification_count";
const contents = "core_course_get_contents";
const plan = '<table><tr><td>2</td><td>ITCS214</td><td>Example</td><td>3</td><td>0</td><td>ITCS123</td></tr></table>';
const tag = id => '<span id="' + id + '">Example</span>';

function rest(form) {
  const name = form.get("wsfunction");
  if (name === "core_webservice_get_site_info") return json({ functions: [courseList, timeline, count, contents].map(name => ({ name })) });
  if (name === courseList) {
    const fields = [...form].filter(([k]) => k.startsWith("requiredfields[")).map(([,v]) => v);
    if (fields.length && !fields.includes("enddate")) return json({ exception: "fixture", message: "Unexpected property enddate" });
    return json({ courses: [{ id: 1, shortname: "691_ITCS214", fullname: "Synthetic course", enddate: 0,
      idnumber: "", summary: null, startdate: 0, visible: true, showactivitydates: true,
      showcompletionconditions: false, pdfexportfont: null, fullnamedisplay: "Example",
      viewurl: "https://example.test/course", courseimage: "", hasprogress: false, isfavourite: false,
      hidden: false, showshortname: true, coursecategory: "Example" }], nextoffset: 1 });
  }
  if (name === timeline) {
    if (form.has("userid")) return json({ exception: "fixture", message: "error/nopermission" });
    if (form.get("limitnum") === "50") return json({ events: Array(50).fill({}), lastid: 4 });
    return json({ events: [], firstid: null, lastid: null });
  }
  if (name === "mod_assign_get_assignments") return json({ courses: [{ id: 1, assignments: [{ id: 2, course: 1, cmid: 3, name: "Practice", duedate: 1800000000 }] }] });
  if (name === "mod_assign_get_submission_status") return json({ lastattempt: { submissionsenabled: true, canedit: true } });
  if (name === count) return json(0);
  if (name === contents || name === "mod_forum_get_forums_by_courses") return json([]);
  throw new Error("Unexpected fixture function " + name);
}

function finance(registration, method, slip) {
  const prefix = registration ? "body" : "ContentPlaceHolder1";
  const number = tag(prefix + "_lblInvoiceNo");
  const row = (cells, tag) => "<tr>" + cells.map(v => "<" + tag + ">" + v + "</" + tag + ">").join("") + "</tr>";
  if (slip) return html(number + '<span id="' + prefix + (registration ? '_lblSemesterText' : '_lblSemester') + '">2/2026</span>' +
    '<table id="' + prefix + '_gvSubjectSlip">' + row(["Subject Code","Subject Name","Credit","R*","G*","Repeat"],"th") +
    row(["ITCS214","Example","3 (3-0)","N","N",""],"td") + '</table><table id="' + prefix + '_gvInvoiceSlip">' +
    row(["Fee Name","Amount"],"th") + row(["Total",registration ? "X.XX" : "1.00"],"td") + "</table>");
  if (method === "POST") {
    const path = registration ? "/Student/e-Registration/Slip.aspx" : "/Student/e-Payment/InvoiceSlip.aspx";
    return html("1|#||4|" + path.length + "|pageRedirect||" + path + "|");
  }
  const columns = registration
    ? ["Semester","Invoice No","R. Type","Register Date","Amount","Paid Date","Receipt No","Register Status"]
    : ["Invoice No","Regist. Date","Regist. Type","#Subj","Amount","Paid Date","Receipt No"];
  const values = registration ? ["2/2026","Example","Normal","","X.XX","","",""] : ["Example","","N","1","1.00","",""];
  const detail = registration ? "btnViewDetail" : "btnDetail";
  return html(`<form><input type="hidden" name="__VIEWSTATE" value="fixture">
    <script>PageRequestManager._initialize('manager','form',['tctl00$${prefix}$UpdatePanel1','panel'])</script>
    ${tag(registration ? "body_StudentInfo_lblStudentID" : "ContentPlaceHolder1_lblStudentID")}
    <select id="${registration ? "body_ddlSemester" : "ContentPlaceHolder1_ddlQuarter"}"><option selected value="692">2/2026</option></select>
    <table id="${registration ? "body_grvInvTrans" : "ContentPlaceHolder1_gvInvoiceList"}">
    ${row([...columns,"View"],"th")}${row([...values,`<a href="javascript:__doPostBack('row$${detail}','')">View</a>`],"td")}
    </table></form>`);
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const path = url.pathname;
  if (SERVICES.some(s => new URL(s.signInUrl).href === url.href)) return html("Fixture sign-in");
  if (path.endsWith("/mobile/launch.php")) {
    const sig = createHash("md5").update(url.origin + url.searchParams.get("passport")).digest("hex");
    return new Response(null, { status: 303, headers: { location: "moodlemobile://token=" + Buffer.from(sig + ":::synthetic").toString("base64") } });
  }
  if (path.endsWith("/rest/server.php")) return rest(new URLSearchParams(init.body));
  if (/e-(Registration|Payment)\//i.test(path)) return finance(/e-Registration/i.test(path), init.method, /Slip\.aspx$/i.test(path));
  if (path.endsWith("/GetClassSchedule")) return json({ d: { "2026-09-10": [{ type: "N", text: "ITCS214 (1) Example", classStart: "09:00", classEnd: "12:00", room: "Example" }] } });
  if (path.endsWith("/GetCalendarEvents")) return json({ d: { complete: true, notes: {} } });
  if (path.endsWith("/GetTodayMemo")) return json({ d: { hasEvent: false, text: "" } });
  if (path.endsWith("/StaffContacts.aspx")) return html('<div class="contact-row">Example</div>');
  if (path.endsWith("/Rules.aspx")) return html(tag("accordionRules"));
  if (path.endsWith("/FormDownload.aspx")) return html(tag("accordionict") + tag("accordiondst"));
  if (path.endsWith("/GradeView.aspx")) return html(tag("tb-student-head1") + `<table><tr class="table-header"></tr>
    <tr><td class="semester"><input name="x$SemesterHeader" value="${teachingSemester()}"></td></tr>
    <tr><td><span class="label">Fixture status</span></td></tr></table>`);
  if (path.endsWith("/GradeReportCur.aspx")) return html('<table class="tbST64"><tr class="trCategory"><td>Core</td><td class="tdTotalCreditEarnStudy">0/3</td></tr></table>');
  if (path.endsWith("/SCalendar.aspx")) return html("initCalendar('[]')");
  if (path.endsWith("/ExamSchedule.aspx")) return html(tag("body_noData"));
  if (path.endsWith("/ActivityView.aspx")) return html(["Sum", "TypeRequire", "TypeAcademic", "TypeResearch"].map(n => '<table id="body_gwAct' + n + '"></table>').join(""));
  if (path.endsWith("/PersonalProfile.aspx")) return html(tag("tb-student-head") + tag("lblStudentID"));
  if (path.endsWith("/clo.php")) return html('<div class="course-content"><table class="table"><tr><td><b>Course title</b></td><td>Example</td></tr><tr><td><b>Prerequisite</b></td><td>-</td></tr></table></div>');
  if (path.endsWith("/attendance.php")) return html('<table class="table-striped"><tr><td>1</td><td>03-Aug-2026</td><td>Attend</td></tr></table>');
  if (path.endsWith("/cancelmakeupclass.php")) return html('<table id="staffTable"></table>');
  // Synthetic ZIP containing a single Word paragraph.
  if (path === "/pluginfile.php/example.docx") return new Response(Buffer.from("UEsDBBQAAAAAAIA7mV1XObH7KwAAACsAAAARAAAAd29yZC9kb2N1bWVudC54bWw8Ym9keT48cD48dD5FeGFtcGxlIGRvY3VtZW50PC90PjwvcD48L2JvZHk+UEsBAhQDFAAAAAAAgDuZXVc5sfsrAAAAKwAAABEAAAAAAAAAAAAAAIABAAAAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAABAAEAPwAAAFoAAAAAAA==", "base64"));
  if (path.startsWith("/pluginfile.php/")) return html("Fixture text");
  if (path.endsWith("/teaching-services/")) return html('<a href="/en/wp-content/uploads/2026/12/69-2_ICT_Class-Schedule_V.3_Up22.12.2026.pdf">Class schedule</a>');
  if (path.includes("/wp-json/wp/v2/pages/")) return json({ id: 4981, link: "https://example.test/", modified: "2026-01-01", title: { rendered: "Example" }, content: { rendered: plan } });
  if (path.includes("/wp-json/wp/v2/")) return json([]);
  if (path.includes("/wp-json/tribe/")) return json({ total: 0, events: [] });
  if (path.endsWith("/AcaStffPublication.aspx")) return html(tag("labAuthorNameEN"));
  const probe = Object.values(STATUS_PROBES).find(p => path === p.path);
  if (probe) return html("<div " + probe.signedIn + ">Fixture</div>");
  throw new Error("Unexpected fixture route " + path);
};
