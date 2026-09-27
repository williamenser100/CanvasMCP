import { DateTime } from 'luxon';
import { CanvasError, TOKEN_INVALID_MESSAGE, type CanvasClient } from '../canvas/client.js';
import type { FileDownloader } from '../canvas/download.js';
import type { Course, FileInfo, Page } from '../canvas/types.js';
import { describeError, log } from '../logger.js';
import type { Resource, ResourceStatus, ResourceType, Store, StoredResource } from '../storage/db.js';
import { extractText, htmlToText, UnsupportedFileError } from './extract.js';

export interface SyncSummary {
  ok: boolean;
  courses: number;
  failedScopes: string[];
  // True when Canvas rejected the token; the run stopped at that point.
  authFailed: boolean;
}

const CALENDAR_PAST_DAYS = 30;
const CALENDAR_FUTURE_DAYS = 180;

// Pulls every supported resource of every active course into the store.
// Each resource group of each course is synced in its own transaction, so a
// failure in one group (say, the files tab being disabled) leaves every other
// group's data intact and is reported for that group only.
export class Syncer {
  private inFlight?: Promise<SyncSummary>;

  constructor(
    private readonly canvas: CanvasClient,
    private readonly downloader: FileDownloader,
    private readonly store: Store,
  ) {}

  // Overlapping calls (timer plus a manual `refresh`) share one run.
  sync(): Promise<SyncSummary> {
    if (!this.inFlight) {
      this.inFlight = this.perform().finally(() => {
        this.inFlight = undefined;
      });
    }
    return this.inFlight;
  }

  get running(): boolean {
    return this.inFlight !== undefined;
  }

  // Deadline questions call this first so due dates are current even between
  // scheduled syncs. Failures propagate (a rejected token as a CanvasError of
  // kind auth) so the caller can label cached data or explain the token.
  async refreshAssignments(courseId: number): Promise<void> {
    const outcome = await this.group(courseId, 'assignment', () => this.assignmentRecords(courseId));
    if (outcome === 'auth') throw new CanvasError('auth', TOKEN_INVALID_MESSAGE);
    if (outcome === 'failed') throw new Error(`Assignment refresh failed for course ${courseId}`);
  }

  private async perform(): Promise<SyncSummary> {
    const started = Date.now();
    let courses: Course[];
    try {
      courses = await this.canvas.courses();
    } catch (error) {
      this.store.recordSync('courses', { ok: false, message: describeError(error) });
      log.error('sync.courses.failed', { error: describeError(error) });
      return { ok: false, courses: 0, failedScopes: ['courses'], authFailed: isAuthError(error) };
    }

    const records = courses.map((course) => this.courseRecord(course));
    this.store.transaction(() => {
      for (const record of records) this.store.upsert(record);
      this.store.reconcile(undefined, 'course', new Set(records.map(keyOf)));
      this.store.recordSync('courses', { ok: true, coverage: `${records.length} active` });
    });

    const failedScopes: string[] = [];
    let authFailed = false;
    for (const course of courses) {
      const result = await this.syncCourse(course.id);
      failedScopes.push(...result.failed);
      if (result.authFailed) {
        // Nothing more can succeed with a rejected token, so the run stops.
        authFailed = true;
        log.error('sync.aborted', { reason: 'canvas token rejected' });
        break;
      }
    }
    log.info('sync.finished', { courses: courses.length, failed: failedScopes.length, authFailed, ms: Date.now() - started });
    return { ok: failedScopes.length === 0 && !authFailed, courses: courses.length, failedScopes, authFailed };
  }

  private async syncCourse(courseId: number): Promise<{ failed: string[]; authFailed: boolean }> {
    const failed: string[] = [];
    const groups: [ResourceType, () => Promise<Resource[]>][] = [
      ['assignment', () => this.assignmentRecords(courseId)],
      ['announcement', () => this.announcementRecords(courseId)],
      ['page', () => this.pageRecords(courseId)],
      ['module', () => this.moduleRecords(courseId)],
      ['file', () => this.fileRecords(courseId)],
      ['calendar', () => this.calendarRecords(courseId)],
    ];
    for (const [type, produce] of groups) {
      const outcome = await this.group(courseId, type, produce);
      if (outcome !== 'ok') failed.push(`${courseId}:${type}`);
      if (outcome === 'auth') return { failed, authFailed: true };
    }
    return { failed, authFailed: false };
  }

  // Runs one listing and commits it atomically. On failure the previous rows
  // and coverage record stay untouched and the outcome says whether the
  // failure was a rejected token, after which no later group can succeed.
  private async group(courseId: number, type: ResourceType, produce: () => Promise<Resource[]>): Promise<'ok' | 'failed' | 'auth'> {
    const scope = `${courseId}:${type}`;
    try {
      const records = await produce();
      this.store.transaction(() => {
        for (const record of records) this.store.upsert(record);
        this.store.reconcile(courseId, type, new Set(records.map(keyOf)));
        this.store.recordSync(scope, { ok: true, coverage: describeCoverage(records) });
      });
      return 'ok';
    } catch (error) {
      this.store.recordSync(scope, { ok: false, message: describeError(error) });
      log.warn('sync.group.failed', { scope, error: describeError(error) });
      return isAuthError(error) ? 'auth' : 'failed';
    }
  }

  private courseRecord(course: Course): Resource {
    const code = course.course_code?.trim();
    const title = code && !course.name.includes(code) ? `${code} ${course.name}` : course.name;
    return {
      course_id: course.id,
      type: 'course',
      remote_id: String(course.id),
      title,
      url: this.canvas.canonicalUrl(`/courses/${course.id}`, course.html_url),
      text: htmlToText(course.syllabus_body ?? ''),
      updated_at: course.updated_at,
      status: 'ok',
    };
  }

  private async assignmentRecords(courseId: number): Promise<Resource[]> {
    const assignments = await this.canvas.assignments(courseId);
    return assignments.map((a) => ({
      course_id: courseId,
      type: 'assignment',
      remote_id: String(a.id),
      title: a.name,
      url: this.canvas.canonicalUrl(`/courses/${courseId}/assignments/${a.id}`, a.html_url),
      text: htmlToText(a.description ?? ''),
      updated_at: a.updated_at,
      status: 'ok',
      due_at: a.due_at ?? null,
      unlock_at: a.unlock_at ?? null,
      lock_at: a.lock_at ?? null,
    }));
  }

  private async announcementRecords(courseId: number): Promise<Resource[]> {
    const announcements = await this.canvas.announcements(courseId);
    return announcements.map((a) => ({
      course_id: courseId,
      type: 'announcement',
      remote_id: String(a.id),
      title: a.title,
      url: this.canvas.canonicalUrl(`/courses/${courseId}/discussion_topics/${a.id}`, a.html_url),
      text: htmlToText(a.message ?? ''),
      updated_at: a.posted_at ?? null,
      status: a.locked_for_user && !a.message ? 'locked' : 'ok',
    }));
  }

  private async pageRecords(courseId: number): Promise<Resource[]> {
    const listed = await this.canvas.pages(courseId);
    const records: Resource[] = [];
    for (const page of listed) {
      const base = {
        course_id: courseId,
        type: 'page' as const,
        remote_id: page.url,
        title: page.title,
        url: this.canvas.canonicalUrl(`/courses/${courseId}/pages/${encodeURIComponent(page.url)}`, page.html_url),
        updated_at: page.updated_at,
      };
      const unchanged = this.unchanged(courseId, 'page', page.url, page.updated_at);
      if (unchanged) {
        records.push(...unchanged);
        continue;
      }
      if (page.locked_for_user) {
        records.push({ ...base, text: '', status: 'locked' });
        continue;
      }
      // The listing omits page bodies; each page is fetched individually.
      try {
        const full: Page = await this.canvas.page(courseId, page.url);
        records.push({ ...base, text: htmlToText(full.body ?? ''), status: full.locked_for_user ? 'locked' : 'ok' });
      } catch (error) {
        rethrowAuth(error);
        records.push({ ...base, text: '', status: 'inaccessible' });
      }
    }
    return records;
  }

  private async moduleRecords(courseId: number): Promise<Resource[]> {
    const records: Resource[] = [];
    for (const module of await this.canvas.modules(courseId)) {
      const items = await this.canvas.moduleItems(courseId, module.id);
      const lines = items.map((item) => `${item.title} [${item.type}]`);
      records.push({
        course_id: courseId,
        type: 'module',
        remote_id: String(module.id),
        title: module.name,
        url: this.canvas.canonicalUrl(`/courses/${courseId}/modules`),
        text: lines.join('; '),
        updated_at: module.updated_at,
        status: 'ok',
      });
    }
    return records;
  }

  private async fileRecords(courseId: number): Promise<Resource[]> {
    const records: Resource[] = [];
    for (const file of await this.canvas.files(courseId)) {
      records.push(...(await this.fileRecord(courseId, file)));
    }
    return records;
  }

  private async fileRecord(courseId: number, file: FileInfo): Promise<Resource[]> {
    const base = {
      course_id: courseId,
      type: 'file' as const,
      remote_id: String(file.id),
      title: file.display_name,
      url: this.canvas.canonicalUrl(`/courses/${courseId}/files/${file.id}`, file.html_url),
      updated_at: file.updated_at,
    };
    const unchanged = this.unchanged(courseId, 'file', String(file.id), file.updated_at);
    if (unchanged) return unchanged;
    if (file.locked_for_user) return [{ ...base, text: '', status: 'locked' }];

    let pages;
    try {
      const data = await this.downloader.download(file);
      pages = await extractText(data, file.content_type ?? '', file.filename ?? file.display_name);
    } catch (error) {
      rethrowAuth(error);
      const status: ResourceStatus = error instanceof UnsupportedFileError ? 'unsupported' : 'failed';
      return [{ ...base, text: '', status }];
    }
    if (!pages.length) return [{ ...base, text: '', status: 'scanned-or-empty' }];
    return pages.map((page) => ({ ...base, text: page.text, page: page.page ?? null, status: 'ok' }));
  }

  private async calendarRecords(courseId: number): Promise<Resource[]> {
    const now = DateTime.utc();
    const events = await this.canvas.calendarEvents(
      courseId,
      now.minus({ days: CALENDAR_PAST_DAYS }),
      now.plus({ days: CALENDAR_FUTURE_DAYS }),
    );
    return events.map((event) => ({
      course_id: courseId,
      type: 'calendar',
      remote_id: String(event.id),
      title: event.title,
      url: this.canvas.canonicalUrl(`/calendar?event_id=${event.id}&include_contexts=course_${courseId}`, event.html_url),
      text: htmlToText(event.description ?? ''),
      updated_at: event.updated_at,
      status: 'ok',
      start_at: event.start_at ?? null,
      end_at: event.end_at ?? null,
    }));
  }

  // Returns the stored rows for a remote object when Canvas reports the same
  // modification time as last sync, so its content need not be fetched again.
  // Rows that failed last time are always retried.
  private unchanged(courseId: number, type: ResourceType, remoteId: string, updatedAt?: string): Resource[] | undefined {
    if (!updatedAt) return undefined;
    const rows = this.store.existing(courseId, type, remoteId);
    if (!rows.length) return undefined;
    const reusable = rows.every((row) => row.updated_at === updatedAt && row.status !== 'failed' && row.status !== 'inaccessible');
    return reusable ? rows.map(toResource) : undefined;
  }
}

function keyOf(resource: Resource): string {
  return `${resource.course_id}:${resource.type}:${resource.remote_id}:${resource.page ?? 0}`;
}

function toResource(row: StoredResource): Resource {
  const { key: _key, fetched_at: _fetched, hash: _hash, ...resource } = row;
  return resource;
}

export function isAuthError(error: unknown): boolean {
  return error instanceof CanvasError && error.kind === 'auth';
}

// A rejected token must abort the whole sync rather than be recorded as one
// inaccessible page after another.
function rethrowAuth(error: unknown): void {
  if (isAuthError(error)) throw error;
}

function describeCoverage(records: Resource[]): string {
  const gaps: Record<string, number> = {};
  for (const record of records) {
    if (record.status !== 'ok') gaps[record.status] = (gaps[record.status] ?? 0) + 1;
  }
  const distinct = new Set(records.map((r) => `${r.type}:${r.remote_id}`)).size;
  const summary = `${distinct} listed`;
  const gapText = Object.entries(gaps)
    .map(([status, count]) => `${status} ${count}`)
    .join(', ');
  return gapText ? `${summary}; gaps: ${gapText}` : summary;
}
