# ICT services: what holds what

Every service signs in through the same Mahidol AD FS. One sign-in covers all of them. Only services the student enabled in setup have operations. Operation ids start with their platform (`mycourses.attendance`); `mu_search` with `platform` set to that prefix narrows to one. When no operation answers a question, say so and point the student to the page.

| Service | Holds | Find operations with |
|---|---|---|
| Student portal (`student.ict.mahidol.ac.th/portal/`) | Personal class timetable with room and instructor, including make-up (`M`), cancelled (`C`) and room-change (`R`) classes; academic calendar and holidays; today's memo; form PDFs (sick leave, academic leave, petitions); staff contact routing | `portal.timetable`, `portal.calendar`, `portal.today_memo`, `portal.forms`, `portal.rules`, `portal.staff_contacts` |
| Student information, myprofile (`student.ict.mahidol.ac.th/myprofile/`) | **Official grades and GPA** per semester (GradeView), curriculum checklist (GradeReportCur), exam schedule, activities and transcript hours, personal profile (sensitive) | `myprofile.grades`, `myprofile.gpa_what_if`, `myprofile.curriculum`, `myprofile.exams`, `myprofile.class_sessions`, `myprofile.activities`, `myprofile.profile` |
| MyCourses (`mycourses.ict.mahidol.ac.th`, Moodle) | Courses, materials and files, assignments and due dates, coursework marks, quizzes, announcements (course forums and site spaces 847/848/849), notifications, cancel/make-up class events, **attendance** | `mycourses.courses`, `mycourses.attendance`, `mycourses.assignments`, `mycourses.announcements`, `mycourses.class_changes`, `mycourses.course_outline`, `mycourses.files`, `mycourses.file_text`, and every granted Moodle function as `moodle.<function>` (see `moodle.md`) |
| e-Registration (`academic.ict.mahidol.ac.th/Student/e-Registration/`) | What the student is registered for, per semester (registration slips: normal, add, drop, withdraw `W`) | `eregistration.semesters`, `eregistration.registration` |
| e-Payment (`academic.ict.mahidol.ac.th/Student/e-Payment/`) | Invoices and receipts per semester; unpaid = no paid date | `epayment.invoices`, `epayment.invoice_detail` |
| Course evaluation, CES (`cur.ict.mahidol.ac.th/ces/`) | Evaluations still to do and the evaluation window. Current grades can be withheld on GradeView until evaluations are done | `ces.pending` |
| Subject selection (`reg.ict.mahidol.ac.th/SelectSubject/`) | Curriculum-group credit progress (GenEd ≥ 30, Specific ≥ 84, Free Elective ≥ 6), the selection window, and a seat reservation for the next term (not a registration) | `subjectselection.overview` |
| Faculty websites (`ict.mahidol.ac.th`, ICT-RIS), public | Staff directory with emails, lecturer publications, the curriculum study plan, internship calls, events, site search. No sign-in | `public.staff`, `public.lecturer`, `public.study_plan`, `public.internships`, `public.events`, `public.search` |

Where sources overlap:

- **Am I registered?** e-Registration is authoritative. The timetable, myprofile's calendar and MyCourses enrolment are not proof of registration.
- **Grades:** official grades are GradeView; MyCourses grades are coursework marks.
- **Attendance** exists only on MyCourses (`mycourses.attendance`); no other service has it.
- **Announcements:** MyCourses forums, especially course 847 "ICT Announcement" and 848 "ICT Registration News".

Writes on these services (registration, add/drop/withdraw, leave, payment, evaluations, subject selection, assignment submission) stay with the student. Explain the steps and deadlines; never claim something was done.

## Semester codes

A 3-digit code `YYn`: `YY` = Buddhist-era year mod 100 of the academic year, `n` = term (1, 2, 3 = summer).

```
code(n, Y) = ((Y + 543) mod 100) * 10 + n      1/2026 -> 691, 2/2026 -> 692, 3/2025 -> 683
inverse(c) = n = c % 10, Y = 2500 + floor(c / 10) - 543
```

The same semester appears as `691` (e-Registration, e-Payment, myprofile, MyCourses prefix `691_ITCS214`), `1/2026` (slips, CES, calendar), `2026 1st Semester` (GradeView), `1 of 2026` (MyCourses category) and B.E. labels like `3/2567` (= 3/2024). The academic year is not the calendar year: term 1/Y runs about Aug–Dec Y, term 2/Y about Jan–May Y+1, summer 3/Y about Jun–Jul Y+1.

Term dates from the faculty calendar:

| Term | Classes begin | Midterms | Last class | Finals |
|---|---|---|---|---|
| 1/2026 | 2026-08-03 | 2026-09-28 → 10-03 | 2026-11-21 (make-up week 11-23 → 11-28) | 2026-11-30 → 12-12 |
| 2/2026 | 2027-01-04 | 2027-03-01 → 03-06 | 2027-04-24 (make-up week 04-26 → 05-01) | 2027-05-03 → 05-15 |
| 3/2026 | 2027-05-31 | – | 2027-07-16 | 2027-07-21 → 07-27 |

Midterm week has no regular classes.

## Two "current" semesters

- **Teaching semester**: the latest term that has started; it stays current through the break. MyCourses' newest `NNN_` course prefix shows it. `mycourses.attendance` uses this one; `mycourses.courses` returns it as `newestSemester`.
- **Registration-target semester**: the next term not yet started. Subject Selection shows the round being selected for, usually this one. `eregistration.registration` defaults to the teaching semester (`semester: "current"`): pass `semester: "next"` to ask about the registration target.

Between terms they differ (in December 2026: teaching 691, registration target 692). Say which one an answer uses.

## Joining a course across services

No shared course id exists. Join on `semesterCode:courseCode`, e.g. `691:ITCS214`. Never join on names (they are truncated or abbreviated differently per service), and keep the semester code: a repeated course appears in two semesters. Course codes look like `ITCS214`, `ITGE102`, `ITLG221`; portal timetable rows read `ITCS214 (1) <name>` where `(1)` is the section.
