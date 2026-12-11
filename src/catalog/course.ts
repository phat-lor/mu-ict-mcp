// Course codes as students type them ("itcs 214", "ITCS-214") against the services' "ITCS214".

/** A typed course code (or numeric id) in the services' form: upper case, no spaces or hyphens. */
export const courseCode = (typed: string): string => typed.trim().toUpperCase().replace(/[\s-]+/g, "");

/** The error for a code that is in none of the rows (`where`: "on GradeView"), naming the codes that are. */
export function unknownCourse(typed: string, where: string, known: Iterable<string | null | undefined>): Error {
  const codes = [...new Set([...known].filter((c): c is string => !!c))].sort();
  return new Error(`${courseCode(typed)} is not a course ${where}${codes.length ? `; its courses are ${codes.join(", ")}` : ""}. Check the code.`);
}
