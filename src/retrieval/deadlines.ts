import { DateTime } from 'luxon';
import { isAuthError, type Syncer } from '../ingestion/sync.js';
import type { Store, StoredResource } from '../storage/db.js';

export interface DeadlineReport {
  dated: StoredResource[];
  undated: StoredResource[];
  // Scopes whose refresh failed, with the time of their last good sync.
  stale: { scope: string; lastSuccess: string | null }[];
}

// Assignments due inside [start, end). Due dates are compared as instants, so
// the window boundaries respect the zone they were built in.
export function assignmentsDue(store: Store, courseId: number | undefined, start: DateTime, end: DateTime): DeadlineReport['dated'] {
  return store.assignments(courseId).filter((assignment) => {
    if (!assignment.due_at) return false;
    const due = DateTime.fromISO(assignment.due_at, { setZone: true });
    return due >= start && due < end;
  });
}

export async function deadlineReport(
  store: Store,
  syncer: Syncer,
  courseId: number | undefined,
  start: DateTime,
  end: DateTime,
): Promise<DeadlineReport> {
  const courses = courseId === undefined ? store.courses() : [store.course(courseId)].filter(Boolean) as StoredResource[];
  const stale: DeadlineReport['stale'] = [];
  for (const course of courses) {
    try {
      await syncer.refreshAssignments(course.course_id);
    } catch (error) {
      // An expired token must surface as such; other failures degrade to
      // cached data with a staleness note.
      if (isAuthError(error)) throw error;
      const state = store.syncStates().find((s) => s.scope === `${course.course_id}:assignment`);
      stale.push({ scope: course.title, lastSuccess: state?.last_success ?? null });
    }
  }
  const undated = store.assignments(courseId).filter((assignment) => !assignment.due_at);
  return { dated: assignmentsDue(store, courseId, start, end), undated, stale };
}
