import type { Service } from "./sso.ts";

// Sign-in entry points found from the ICT student portal (2026-12). Each ICT app is its own
// AD FS OIDC client; MyCourses is a SAML SP on the same AD FS.
export const SERVICES: Service[] = [
  {
    // JSON page methods: ClassSchedule.aspx/GetClassSchedule {startDate,endDate} (personal timetable),
    // StudentPortal.aspx/GetCalendarEvents (academic calendar, also public), GetTodayMemo.
    name: "portal",
    label: "Student portal",
    summary: "Class schedule, academic calendar",
    origin: "https://student.ict.mahidol.ac.th",
    signInUrl: "https://student.ict.mahidol.ac.th/portal/OAuthCallback.aspx?action=signin",
    // Signed out, the portal still answers 200: page methods return empty data and the page shows "Login".
    isSignedOutPage: (page) => page.body.includes("ctl00$btnLogin"),
    signedOutProbePath: "/portal/StudentPortal.aspx",
  },
  {
    // Server-rendered WebForms, GET pages, no JSON: PersonalProfile, GradeView (per-term grades + GPA),
    // GradeReportCur (curriculum checklist with grades/prereqs), GradeSimulator, ActivityView,
    // ExamSchedule, SCalendar (events as JSON inside initCalendar('…')).
    // Its sign-in replaces the portal's ASP.NET_SessionId when cookies are shared.
    name: "myprofile",
    label: "Student information",
    summary: "Grades, curriculum progress, activities, exams",
    origin: "https://student.ict.mahidol.ac.th",
    signInUrl: "https://student.ict.mahidol.ac.th/myprofile/OAuthcallback.aspx?action=signin&page=profile",
    // Signed out, protected pages redirect to its own Default.aspx ("Please Log In"), not to AD FS.
    isSignedOutPage: (page) => /\/myprofile\/Default\.aspx$/i.test(new URL(page.url).pathname) || page.body.includes("Please Log In"),
  },
  {
    // Moodle: use the REST API with a wstoken from the mobile launch flow (see moodle.ts).
    name: "mycourses",
    label: "MyCourses",
    summary: "Courses, assignments, announcements, Moodle grades",
    origin: "https://mycourses.ict.mahidol.ac.th",
    signInUrl:
      "https://mycourses.ict.mahidol.ac.th/auth/saml2/login.php?wants=https%3A%2F%2Fmycourses.ict.mahidol.ac.th%2F&idp=333b5ee96be2a2062bb8ca7793f7212d&passive=off",
    // Signed out (MoodleSession expired, 8 h), pages redirect to its own login page, not to AD FS.
    isSignedOutPage: (page) => new URL(page.url).pathname === "/login/index.php",
  },
  {
    // WebForms postbacks. Lists courses still to evaluate; submitting evaluations should stay with the student.
    name: "course-evaluation",
    label: "Course evaluation",
    summary: "Evaluations still to do",
    origin: "https://cur.ict.mahidol.ac.th",
    signInUrl: "https://cur.ict.mahidol.ac.th/ces/OAuthcallback.aspx?action=signin",
  },
  {
    // WebForms postbacks (curriculum-group tabs). Shows curriculum-group credit progress and selections.
    // "Edit Selection" is a time-windowed write action.
    name: "subject-selection",
    label: "Subject selection",
    summary: "Curriculum groups and selected subjects",
    origin: "https://reg.ict.mahidol.ac.th",
    signInUrl: "https://reg.ict.mahidol.ac.th/SelectSubject/OAuthCallback.aspx?action=signin",
  },
  {
    // WebForms; semester dropdown autoposts. Registration, add/drop/withdraw, leave: high-stakes writes.
    name: "e-registration",
    label: "e-Registration",
    summary: "Registration results by semester",
    origin: "https://academic.ict.mahidol.ac.th",
    signInUrl: "https://academic.ict.mahidol.ac.th/student/e-registration/OAuthCallback.aspx?action=signin",
  },
  {
    // WebForms; semester dropdown autoposts. Invoice/receipt list (read-only).
    name: "e-payment",
    label: "e-Payment",
    summary: "Invoices and receipts",
    origin: "https://academic.ict.mahidol.ac.th",
    signInUrl: "https://academic.ict.mahidol.ac.th/student/e-payment/OAuthCallback.aspx?action=signin",
  },
];

/** Signed in on the first tool call; the rest sign in on first use. */
export const WARM_SERVICES = ["portal", "myprofile", "mycourses"];

/**
 * How mu_status checks a sign-in: GET the page the service's own sign-in lands on and look for an
 * element only the signed-in page has. Several apps answer a signed-out request with their own
 * login page (200, same title) instead of an error, so "the request worked" is not proof.
 * Each path is the app's post-sign-in home, a plain read: never its Default.aspx (a signed-in GET
 * of e-Registration's ends the app session), Error.aspx, the OAuth callback or any Moodle page
 * that records a view of course content.
 */
export const STATUS_PROBES: Record<string, { path: string; signedIn: string }> = {
  portal: { path: "/portal/StudentPortal.aspx", signedIn: 'data-authenticated="true"' },
  myprofile: { path: "/myprofile/PersonalProfile.aspx", signedIn: 'id="lblStudentID"' },
  // The dashboard; Moodle sends a signed-out request to /login/index.php instead.
  mycourses: { path: "/my/", signedIn: 'id="page-my-index"' },
  "course-evaluation": { path: "/ces/MainStd.aspx", signedIn: 'id="ContentPlaceHolder1_labtitle"' },
  "subject-selection": { path: "/SelectSubject/Menu.aspx", signedIn: 'id="ContentPlaceHolder1_lbStdId"' },
  "e-registration": { path: "/Student/e-Registration/Main.aspx", signedIn: 'id="body_StudentInfo_lblStudentID"' },
  // Signed out, this page redirects to the AD FS sign-out; the session reports that redirect instead of following it.
  "e-payment": { path: "/Student/e-Payment/InvoiceList.aspx", signedIn: 'id="ContentPlaceHolder1_lblStudentID"' },
};
