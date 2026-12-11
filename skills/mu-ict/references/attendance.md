# Class attendance

## Where it comes from

Attendance is recorded only on MyCourses, on a page the faculty added to every credit course: `/course/attendance.php?id=<courseid>`, linked from the course page banner "Your attendance a/r (p%)". No Moodle web-service function, and no other ICT service, has attendance. MyCourses' standard attendance plugin is not installed, so no `moodle.*` operation has it; use `mycourses.attendance`.

The page lists one row per scheduled meeting of the student's own section, make-up classes included:

| Status on the page | `mycourses.attendance` status | Counts as attended | Counts as recorded |
|---|---|---|---|
| Attend | `attend` | yes | yes |
| Attend (Late) | `late` | yes | yes |
| Leave | `leave` | yes | yes |
| Absent | `absent` | no | yes |
| `-` | `unrecorded` | no | no |

- **`-` means the meeting has not been recorded yet, not that the student was absent.** Recording often lags by weeks, so past dates can still be `-`. Never report `unrecorded` meetings as absences.
- Leave counts as attended. Absent is the only status that lowers the percentage.
- percent = (attend + late + leave) / recorded × 100, two decimals, the same rule as the MyCourses banner. With nothing recorded, percent is `null`, not 0.
- A date can appear twice (two meetings that day, or a make-up). Rows are keyed by `no`.
- Late and Leave are rare; most courses use only Attend, Absent and `-`.
- The banner's colour does not change with the rate; there is no published warning threshold on the page. Do not invent one: if the student asks about a minimum attendance rule, say the page does not state it and suggest the course outline or the instructor.

## Reading `mycourses.attendance`

Call `mu_call { id: "mycourses.attendance", args: {} }`, or `args: { course: "ITCS214" }` (a code or a MyCourses course id) for one course. It always reads the current teaching semester.

Output (`structuredContent`):

- `semester`: `{ code: "691", label: "1/2026" }`.
- `courses[]`: `code`, `name`, `courseId`, `sessions[]` (`no`, `date` as `YYYY-MM-DD`, `status`), `counts` per status, `recorded`, `percent`, `lastRecordedDate`, `lastSessionDate`, `banner` (the page's own `a/r (p%)` when shown, else `null`) and `warning` when the banner and the rows disagree. The rows are what the operation counts; mention a warning to the student instead of hiding it.
- `errors[]`: courses whose page could not be read (for example a course without an attendance page). Other courses are still returned.
- `note`: the `-` explanation above.

Only credit courses (short names like `691_ITCS214`) have the page; the site spaces 847, 848 and 849 do not.

## Answering well

- Lead with the percentage and the counts, then say how many meetings are not recorded yet and the last recorded date, so the student knows how current the figure is.
- For "how many more can I miss", compute from the counts and say that unrecorded meetings may still change the result.
- For a sick-day absence, the faculty's process is the In-Class Absence form to the instructor within 7 working days with a medical certificate (portal Forms page); the attendance page itself cannot be changed by the student.
