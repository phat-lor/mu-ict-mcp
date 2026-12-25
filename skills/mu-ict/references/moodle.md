# MyCourses (Moodle) through the gateway

MyCourses (`mycourses.ict.mahidol.ac.th`) runs Moodle 4.5.5. The server holds a mobile-app token for the student and calls Moodle's REST web service with it. The site grants 440 functions to that token; 437 have an exact schema in the server, and 3 are plugin functions without one (they cannot be called).

## Workflow: search → describe → call

Every granted function with a schema is an operation `moodle.<function>`.

1. `mu_search { query: "forum discussions", platform: "moodle" }` returns ranked ids with `read`/`write`. Curated operations (`mycourses.*`) rank above raw functions on ties; prefer them when they fit.
2. `mu_describe { id: "moodle.mod_forum_get_forum_discussions" }` returns the description, a parameter table, the returns outline, the `input` JSON Schema and an example call (required fields only, with placeholders: `0` for numbers, `"<alpha>"`-style for strings naming Moodle's cleaning type).
3. `mu_call { id, args }`. Arguments are JSON; nested arrays and objects are fine (`{ "courseids": [746, 747] }`). Strings such as `"5"` and `"true"` are converted to the schema's type, missing optional fields get Moodle's defaults, and unknown or wrongly typed fields come back as a list of errors before anything is sent.

Refused: every write function (not enabled in this release; still shown by search and describe as `write` so you can explain it), and never offered at all: `*_view_*` functions (they log views and can tick completion), message sends, plugin functions without a schema, and a few functions typed "read" that write or expose credentials (`core_course_set_favourite_courses`, `mod_quiz_get_attempt_data`, `tool_mobile_get_tokens_for_qr_login`, `tool_mobile_get_autologin_key`, `core_calendar_get_calendar_export_token`, `mod_lti_get_tool_launch_data`, `tool_mobile_call_external_functions`). The result is in `structuredContent`; the text copy is cut at about 20,000 characters, and a result over 200,000 characters is refused, so narrow such calls (one course id, a smaller `limitnum`, a shorter time window).

## Useful read functions

Ids: Moodle has the **course id** (`746`), the **course-module id or cmid** (the `id=` in `/mod/assign/view.php?id=<cmid>`), and the **instance id** of the activity itself (the assignment id, forum id, quiz id). They are different numbers.

| Operation (`moodle.` + name) | Args | What you get, and gotchas |
|---|---|---|
| `core_course_get_enrolled_courses_by_timeline_classification` | `classification`: `inprogress`, `future`, `past`, `all`, `hidden`, … | `courses[]` with `id`, `shortname` (`691_ITCS214`), `fullname`, `startdate`, `enddate`, `progress`. Old enrolments are removed after each semester, so `past` is usually empty. `mycourses.courses` gives the same list with semester codes parsed and site spaces flagged |
| `core_course_get_contents` | `courseid` | Sections with `modules[]` (`id` = cmid, `instance`, `modname`, `name`, `url`, `dates`, `contents[]` files with `fileurl`). **Section `summary` HTML can hold the main lecture files** (some courses keep all slides there), and those files are not in `contents[]`: read the summaries too |
| `core_course_get_updates_since` | `courseid`, `since` (Unix time) | What changed per cm: `contentfiles`, `introfiles`, `discussions` (these item ids are first-post ids, not discussion ids), `submissions`, `grades`, … |
| `core_calendar_get_action_events_by_timesort` | `timesortfrom`, `timesortto`, `limitnum` (default 20), `aftereventid`, `limittononsuspendedevents: true` | What is due or overdue (raw; `mycourses.assignments` adds submission status). The dashboard asks from today 00:00 minus 14 days; "next 7 days" = 0..7 days from today midnight. Page with `aftereventid` = the last `lastid`. `overdue: true` with `action.actionable: true` = late but still submittable. Submitted work drops out. Event `instance` is the **cmid**, not the assignment id. Group-override events (`groupid` set, named like `<name> - Section N (Due date)`) replace the default due date for that student |
| `core_calendar_get_action_events_by_courses` | `courseids`, `timesortfrom`, `timesortto`, `limitnum` (default 10) | Same events grouped by course |
| `core_calendar_get_calendar_monthly_view` | `year`, `month`, `courseid` (default 1 = all), `day` | Includes per-section **cancel and make-up** class events: `eventtype: "group"`, name `[Cancel]-691_ITCS216` or `[Make-up]-…`, room in `description` (`Room : <room>`, `(Change Room)Room : …`), section in `groupname` |
| `core_calendar_get_calendar_upcoming_view` | `courseid` (default 1) | Upcoming events list |
| `mod_assign_get_assignments` | `courseids` | Per assignment `id` (instance id), `cmid`, `name`, `duedate`, `cutoffdate`, `allowsubmissionsfromdate`, `intro`, `introattachments`, `configs[]` (max files, max size, file types, online text). Use it to map cmid → assignment id |
| `mod_assign_get_submission_status` | `assignid` = the **instance id**, not the cmid | `lastattempt.submission.status` (`new`, `draft`, `submitted`, `reopened`), files, `gradingstatus`, `feedback` (grade, comments) |
| `gradereport_overview_get_course_grades` | none | Course totals per course (often not released) |
| `gradereport_user_get_grade_items` | `courseid`, `userid` = the student's own id (from `core_webservice_get_site_info.userid`); left out it defaults to 0 = every student, which is refused ("View grades of other users") | Every grade item: `itemname`, `gradeformatted`, `grademax`, `percentageformatted`, `weightformatted`, `feedback`. `-` means not released or not graded (indistinguishable). Coursework marks, not official grades |
| `mod_forum_get_forums_by_courses` | `courseids` | Forums with `id` (forum id), `cmid`, `type` (`news` = Announcements), `numdiscussions` |
| `mod_forum_get_forum_discussions` | `forumid`, `sortorder` (-1 default), `page`, `perpage` | Discussions (subject, author, times, `discussion` id, `pinned`) |
| `mod_forum_get_discussion_posts` | `discussionid`, `sortby`, `sortdirection` | Posts with HTML `message` and `attachments[]`. Many announcements link public Google Drive files in the message |
| `mod_quiz_get_quizzes_by_courses` | `courseids` | `timeopen`, `timeclose`, `timelimit`, `attempts`, `grademethod` |
| `mod_quiz_get_user_attempts` / `mod_quiz_get_user_best_grade` | `quizid` (instance id); attempts default `status: "finished"` | Attempts and best grade. A paper quiz's grade may only be in the gradebook: prefer `gradereport_user_get_grade_items` |
| `message_popup_get_popup_notifications` | `useridto` (from `core_webservice_get_site_info.userid`), `newestfirst`, `limit` | Assignment and quiz notifications (due soon, overdue, quiz opening); older than about a month are purged. Forum posts are not notifications: read the forums |
| `core_course_search_courses` + `core_user_get_users_by_field` | `criterianame: "search"`, `criteriavalue: <shortname>`; then `field: "id"`, `values: [teacherId]` | Course `contacts[]` (teacher id and name), then the teacher's `email`. Filter search results to enrolled course ids: next term's courses show up too |
| `mod_resource_get_resources_by_courses`, `mod_folder_get_folders_by_courses`, `mod_url_get_urls_by_courses`, `mod_page_get_pages_by_courses` | `courseids` | Files, folders, links and pages per course |
| `core_group_get_course_user_groups` | `courseid` | The student's group, named `Section N` or `Group X` |

## Announcements

Course news forums plus three site-wide spaces: course 847 "ICT Announcement", 848 "ICT Registration News", 849 "ICT Internship Opportunities". Find each news forum with `mod_forum_get_forums_by_courses` (`type: "news"`), then list discussions and read posts. Site-space forums allow replies; never act on a reply link.

## Files

Use `mycourses.files` for a course's files, slides and folders (it reads section summaries too) and `mycourses.file_text` to read one file's text (text, code, CSV, HTML, notebooks). With explicit opt-in, pass `documents: true` for bounded local extraction of PDF (pdftotext), DOCX and PPTX (Python 3). No OCR. For unsupported files or missing helpers, give the student the link without `/webservice` (`/pluginfile.php/…`), which opens in their signed-in browser; raw `fileurl` values point at `/webservice/pluginfile.php/…` and need the token, which the server keeps to itself. Resource URLs change when a teacher replaces a file; don't keep old links.

## Not available

- Messaging is disabled site-wide (`core_message_*` conversation functions answer `disabled`); competencies are disabled.
- No attendance function exists: use `mycourses.attendance` (see `attendance.md`).
- Course details, CLOs, instructors and section timetables (`/course/clo.php`) have no function: use `mycourses.course_outline`.
- Due dates with submission status in one call: `mycourses.assignments`; announcements across courses and site spaces: `mycourses.announcements`; upcoming cancelled and make-up classes: `mycourses.class_changes`.
- Previous academic years are on a separate site (`mycourses2025.ict…`) that this server does not read.
