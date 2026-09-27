import type { StoredResource } from '../storage/db.js';

// KTH course codes look like DD1337 or SF1624; a trailing letter appears in
// some newer codes.
const COURSE_CODE = /\b[A-Z]{2,4}\d{3,4}[A-Z]?\b/g;

export function courseCodesIn(text: string): string[] {
  return [...new Set((text.toUpperCase().match(COURSE_CODE) ?? []).map((code) => code))];
}

// Courses whose title contains a course code mentioned in the text, or whose
// name (the title with codes and term markers removed) appears in the text.
export function matchCourses(courses: StoredResource[], text: string): StoredResource[] {
  const codes = courseCodesIn(text);
  const lower = text.toLowerCase();
  return courses.filter((course) => {
    const title = course.title.toUpperCase();
    if (codes.some((code) => title.includes(code))) return true;
    const name = courseName(course.title).toLowerCase();
    return name.length >= 4 && lower.includes(name);
  });
}

// "SF1624 HT26 Algebra och geometri" becomes "Algebra och geometri".
export function courseName(title: string): string {
  return title
    .replace(COURSE_CODE, '')
    .replace(/\b(HT|VT)\d{2}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}
