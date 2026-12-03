import { DateTime } from 'luxon';
import { CanvasError, tokenRejectedMessage, type CanvasClient } from '../canvas/client.js';
import type { FileDownloader } from '../canvas/download.js';
import type { Course, FileInfo, Page } from '../canvas/types.js';
import { matchesLecture } from '../retrieval/lectures.js';
import { describeError, log } from '../logger.js';
import type { Resource, ResourceStatus, ResourceType, Store, StoredResource } from '../storage/db.js';
import { extractText, htmlToText, UnsupportedFileError } from './extract.js';
import { CourseDiscovery } from './discovery.js';

export interface SyncSummary {
  ok: boolean;
  courses: number;
  failedScopes: string[];
  partialScopes: string[];
  // True when Canvas rejected the token; the run stopped at that point.
  authFailed: boolean;
}

const CALENDAR_PAST_DAYS = 30;
const CALENDAR_FUTURE_DAYS = 180;

interface ResourceBatch {
  records: Resource[];
  complete: boolean;
  note?: string;
}

export interface LectureMaterials {
  records: StoredResource[];
  notes: string[];
}

// Pulls every supported resource of every active course into the store.
// Each resource group of each course is synced in its own transaction, so a
// failure in one group (say, the files tab being disabled) leaves every other
// group's data intact and is reported for that group only.
export class Syncer {
  private inFlight?: Promise<SyncSummary>;
  private coursesInFlight?: Promise<Course[]>;
  private readonly courseRuns = new Map<number, Promise<SyncSummary>>();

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
    return this.inFlight !== undefined || this.courseRuns.size > 0;
  }

  // Lightweight discovery: MCP can answer immediately without downloading
  // every file in every course before its first tool call.
  refreshCourses(): Promise<Course[]> {
    if (!this.coursesInFlight) {
      this.coursesInFlight = this.fetchCourses().finally(() => { this.coursesInFlight = undefined; });
    }
    return this.coursesInFlight;
  }

  private async fetchCourses(): Promise<Course[]> {
    try {
      const courses = await this.canvas.courses();
      const records = courses.map(course => this.courseRecord(course));
      this.store.transaction(() => {
        for (const record of records) this.store.upsert(record);
        this.store.reconcile(undefined, 'course', new Set(records.map(keyOf)));
        this.store.recordSync('courses', { ok: true, coverage: `${records.length} active` });
      });
      return courses;
    } catch (error) {
      this.store.recordSync('courses', { ok: false, message: describeError(error) });
      throw error;
    }
  }

  refreshCourse(courseId: number): Promise<SyncSummary> {
    const existing = this.courseRuns.get(courseId);
    if (existing) return existing;
    const run = (async () => {
      const course = (await this.refreshCourses()).find(c => c.id === courseId);
      if (!course) throw new Error('Course is not active or accessible.');
      const result = await this.syncCourse(course.id, course.syllabus_body ?? '');
      const partialScopes = this.store.syncStates().filter(s => s.scope.startsWith(`${courseId}:`) &&
        !s.last_error && s.coverage.includes('partial coverage')).map(s => s.scope);
      return { ok: result.failed.length === 0, courses: 1, failedScopes: result.failed, partialScopes, authFailed: result.authFailed };
    })().finally(() => { this.courseRuns.delete(courseId); });
    this.courseRuns.set(courseId, run);
    return run;
  }

  // Resolve file metadata through a course-scoped GET even on cache hits,
  // so newly locked/deleted files cannot be served as readable cached text.
  async readFile(courseId: number, fileId: number): Promise<Resource[]> {
    let rows: Resource[];
    try {
      rows = await this.fileRecord(courseId, await this.canvas.file(courseId, fileId));
    } catch (error) {
      rethrowAuth(error);
      rows = [{ course_id: courseId, type: 'file', remote_id: String(fileId),
        title: 'Canvas file', url: this.canvas.canonicalUrl(`/courses/${courseId}/files/${fileId}`),
        text: '', status: isForbidden(error) ? 'inaccessible' : 'failed' }];
    }
    this.store.transaction(() => {
      for (const row of rows) this.store.upsert(row);
      this.store.reconcile(courseId, 'file', new Set(rows.map(keyOf)), new Set([String(fileId)]));
    });
    return rows;
  }

  // Original bytes use the same course-scoped permission check and safe
  // downloader as text reads, without extraction or cached-text reuse.
  async downloadFile(courseId: number, fileId: number) {
    const file = await this.canvas.file(courseId, fileId);
    if (file.id !== fileId) throw new CanvasError('invalid', 'Canvas returned a different file id');
    if (file.locked_for_user) throw new CanvasError('forbidden', 'Canvas file is locked for this user');
    return { file, bytes: await this.downloader.download(file) };
  }

  // A question about one lecture must not wait behind the entire course
  // history's background sync. Discover its module links and read the actual
  // documents through the same approved client/downloader and local cache.
  async lectureMaterials(courseId: number, lecture: number): Promise<LectureMaterials> {
    const discovery = new CourseDiscovery(this.canvas.origin, courseId);
    const notes: string[] = [];
    for (const module of await this.canvas.modules(courseId)) {
      for (const item of await this.canvas.moduleItems(courseId, module.id)) {
        if (!matchesLecture(item.title, lecture)) continue;
        const locked = module.state === 'locked' || item.content_details?.locked_for_user === true;
        if (item.type === 'Page' && item.page_url) discovery.page(item.page_url, item.title, locked);
        if (item.type === 'File' && item.content_id) discovery.file(item.content_id, item.title, locked);
      }
    }
    if (!discovery.pages.size && !discovery.files.size) {
      return { records: [], notes: [`No module page or file matches lecture ${lecture} in this course.`] };
    }
    const resources: Resource[] = [];
    let pageCount = 0;
    for (const [slug, reference] of discovery.pages) {
      if (pageCount++ >= 12) { notes.push('Linked page discovery reached its limit.'); break; }
      const base = {
        course_id: courseId, type: 'page' as const, remote_id: slug, title: reference.title,
        url: this.canvas.canonicalUrl(`/courses/${courseId}/pages/${encodeURIComponent(slug)}`), text: '',
      };
      if (reference.locked) {
        resources.push({ ...base, status: 'locked' });
        notes.push(`${reference.title}: locked.`);
        continue;
      }
      try {
        const page = await this.canvas.page(courseId, slug);
        resources.push({ ...base, title: page.title, updated_at: page.updated_at,
          text: page.locked_for_user ? '' : htmlToText(page.body ?? ''), status: page.locked_for_user ? 'locked' : 'ok' });
        if (page.locked_for_user) notes.push(`${page.title}: locked.`);
        else discovery.html(page.body ?? '', `/courses/${courseId}/pages/${encodeURIComponent(slug)}`);
      } catch (error) {
        rethrowAuth(error);
        resources.push({ ...base, status: isForbidden(error) ? 'inaccessible' : 'failed' });
        notes.push(`${reference.title}: could not be read.`);
      }
    }
    let fileCount = 0;
    for (const [id, reference] of discovery.files) {
      if (fileCount++ >= 12) { notes.push('Linked file discovery reached its limit.'); break; }
      const base = {
        course_id: courseId, type: 'file' as const, remote_id: String(id), title: reference.title,
        url: this.canvas.canonicalUrl(`/courses/${courseId}/files/${id}`), text: '',
      };
      if (reference.locked) {
        resources.push({ ...base, status: 'locked' });
        notes.push(`${reference.title}: locked.`);
        continue;
      }
      try {
        const rows = await this.fileRecord(courseId, await this.canvas.file(courseId, id));
        resources.push(...rows);
        if (rows[0]?.status !== 'ok') notes.push(`${rows[0]?.title ?? reference.title}: ${rows[0]?.status ?? 'no text'}.`);
      } catch (error) {
        rethrowAuth(error);
        resources.push({ ...base, status: isForbidden(error) ? 'inaccessible' : 'failed' });
        notes.push(`${reference.title}: could not be read.`);
      }
    }
    this.store.transaction(() => {
      for (const resource of resources) this.store.upsert(resource);
      for (const type of ['page', 'file'] as const) {
        const rows = resources.filter(r => r.type === type);
        this.store.reconcile(courseId, type, new Set(rows.map(keyOf)), new Set(rows.map(r => r.remote_id)));
      }
    });
    // Prioritize file text over the page's timetable and link labels.
    const rows = resources.filter(r => r.status === 'ok').sort((a, b) => Number(b.type === 'file') - Number(a.type === 'file'));
    return { records: rows.map(r => this.store.get(keyOf(r))!).filter(Boolean), notes };
  }

  // Deadline questions call this first so due dates are current even between
  // scheduled syncs. Failures propagate (a rejected token as a CanvasError of
  // kind auth) so the caller can label cached data or explain the token.
  async refreshAssignments(courseId: number): Promise<void> {
    const outcome = await this.group(courseId, 'assignment', () => this.assignmentRecords(courseId));
    if (outcome === 'auth') throw new CanvasError('auth', tokenRejectedMessage(this.canvas.origin));
    if (outcome === 'failed') throw new Error(`Assignment refresh failed for course ${courseId}`);
  }

  private async perform(): Promise<SyncSummary> {
    const started = Date.now();
    let courses: Course[];
    try {
      courses = await this.refreshCourses();
    } catch (error) {
      this.store.recordSync('courses', { ok: false, message: describeError(error) });
      log.error('sync.courses.failed', { error: describeError(error) });
      return { ok: false, courses: 0, failedScopes: ['courses'], partialScopes: [], authFailed: isAuthError(error) };
    }

    const failedScopes: string[] = [];
    let authFailed = false;
    for (const course of courses) {
      const result = await this.syncCourse(course.id, course.syllabus_body ?? '');
      failedScopes.push(...result.failed);
      if (result.authFailed) {
        // Nothing more can succeed with a rejected token, so the run stops.
        authFailed = true;
        log.error('sync.aborted', { reason: 'canvas token rejected' });
        break;
      }
    }
    const courseIds = new Set(courses.map(c => c.id));
    const partialScopes = this.store.syncStates()
      .filter(s => !s.last_error && courseIds.has(Number(s.scope.split(':')[0])) && s.coverage.includes('partial coverage'))
      .map(s => s.scope);
    log.info('sync.finished', { courses: courses.length, failed: failedScopes.length, partial: partialScopes.length, authFailed, ms: Date.now() - started });
    return { ok: failedScopes.length === 0 && !authFailed, courses: courses.length, failedScopes, partialScopes, authFailed };
  }

  private async syncCourse(courseId: number, syllabus: string): Promise<{ failed: string[]; authFailed: boolean }> {
    const failed: string[] = [];
    const discovery = new CourseDiscovery(this.canvas.origin, courseId);
    discovery.html(syllabus, `/courses/${courseId}`);
    const groups: [ResourceType, () => Promise<Resource[] | ResourceBatch>][] = [
      ['module', () => this.moduleRecords(courseId, discovery)],
      ['assignment', () => this.assignmentRecords(courseId, discovery)],
      ['announcement', () => this.announcementRecords(courseId, discovery)],
      ['page', () => this.pageRecords(courseId, discovery)],
      ['file', () => this.fileRecords(courseId, discovery)],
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
  private async group(courseId: number, type: ResourceType, produce: () => Promise<Resource[] | ResourceBatch>): Promise<'ok' | 'failed' | 'auth'> {
    const scope = `${courseId}:${type}`;
    try {
      const result = await produce();
      const batch: ResourceBatch = Array.isArray(result) ? { records: result, complete: true } : result;
      const { records } = batch;
      this.store.transaction(() => {
        for (const record of records) this.store.upsert(record);
        this.store.reconcile(courseId, type, new Set(records.map(keyOf)), batch.complete ? undefined : new Set(records.map(r => r.remote_id)));
        const coverage = describeCoverage(records) + (batch.note ? `; ${batch.note}` : '');
        this.store.recordSync(scope, { ok: true, coverage });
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

  private async assignmentRecords(courseId: number, discovery?: CourseDiscovery): Promise<Resource[]> {
    const assignments = await this.canvas.assignments(courseId);
    for (const a of assignments) discovery?.html(a.description ?? '', `/courses/${courseId}/assignments/${a.id}`);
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

  private async announcementRecords(courseId: number, discovery: CourseDiscovery): Promise<Resource[]> {
    const announcements = await this.canvas.announcements(courseId);
    for (const a of announcements) {
      if (!a.locked_for_user) discovery.html(a.message ?? '', `/courses/${courseId}/discussion_topics/${a.id}`);
    }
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

  private async pageRecords(courseId: number, discovery: CourseDiscovery): Promise<ResourceBatch> {
    let complete = true;
    try {
      for (const page of await this.canvas.pages(courseId)) discovery.page(page.url, page.title, page.locked_for_user);
    } catch (error) {
      if (!isForbidden(error)) throw error;
      complete = false;
      // Without a listing, absence from the module graph proves nothing.
      // Recheck known objects individually rather than dropping cached data.
      for (const known of this.store.knownResources(courseId, 'page')) discovery.page(known.remote_id, known.title);
    }
    const records: Resource[] = [];
    // Map iteration also visits pages discovered in earlier page bodies.
    // Identifier deduplication and the discovery limit bound cycles and size.
    for (const [slug, reference] of discovery.pages) {
      const base = {
        course_id: courseId,
        type: 'page' as const,
        remote_id: slug,
        title: reference.title,
        url: this.canvas.canonicalUrl(`/courses/${courseId}/pages/${encodeURIComponent(slug)}`),
      };
      if (reference.locked) {
        records.push({ ...base, text: '', status: 'locked' });
        continue;
      }
      try {
        // Recheck the object, including its access flags, every sync. Raw HTML
        // is used only here for link discovery, never stored as model context.
        const full: Page = await this.canvas.page(courseId, slug);
        if (!full.locked_for_user) discovery.html(full.body ?? '', `/courses/${courseId}/pages/${encodeURIComponent(slug)}`);
        records.push({ ...base, title: full.title, updated_at: full.updated_at,
          text: full.locked_for_user ? '' : htmlToText(full.body ?? ''), status: full.locked_for_user ? 'locked' : 'ok' });
      } catch (error) {
        rethrowAuth(error);
        records.push({ ...base, text: '', status: isForbidden(error) ? 'inaccessible' : 'failed' });
      }
    }
    return discoveryBatch(records, complete, discovery);
  }

  private async moduleRecords(courseId: number, discovery: CourseDiscovery): Promise<Resource[]> {
    const records: Resource[] = [];
    for (const module of await this.canvas.modules(courseId)) {
      const items = await this.canvas.moduleItems(courseId, module.id);
      for (const item of items) {
        const locked = module.state === 'locked' || item.content_details?.locked_for_user === true;
        if (item.type === 'Page' && item.page_url) discovery.page(item.page_url, item.title, locked);
        if (item.type === 'File' && item.content_id) discovery.file(item.content_id, item.title, locked);
        if (!locked && item.type === 'ExternalUrl' && item.external_url) {
          discovery.link(item.external_url, `/courses/${courseId}/modules`, item.title);
        }
      }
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

  private async fileRecords(courseId: number, discovery: CourseDiscovery): Promise<ResourceBatch> {
    let complete = true;
    const listed = new Map<number, FileInfo>();
    try {
      for (const file of await this.canvas.files(courseId)) {
        listed.set(file.id, file);
        discovery.file(file.id, file.display_name, file.locked_for_user);
      }
    } catch (error) {
      if (!isForbidden(error)) throw error;
      complete = false;
      for (const known of this.store.knownResources(courseId, 'file')) discovery.file(Number(known.remote_id), known.title);
    }
    const records: Resource[] = [];
    for (const [id, reference] of discovery.files) {
      const unavailable = {
        course_id: courseId, type: 'file' as const, remote_id: String(id),
        title: reference.title, url: this.canvas.canonicalUrl(`/courses/${courseId}/files/${id}`), text: '',
      };
      if (reference.locked) {
        records.push({ ...unavailable, status: 'locked' });
        continue;
      }
      try {
        // Use metadata from a successful listing or the approved individual
        // endpoint. Never use document-supplied download/verifier URLs.
        const file = listed.get(id) ?? await this.canvas.file(courseId, id);
        records.push(...(await this.fileRecord(courseId, file)));
      } catch (error) {
        rethrowAuth(error);
        records.push({ ...unavailable, status: isForbidden(error) ? 'inaccessible' : 'failed' });
      }
    }
    return discoveryBatch(records, complete, discovery);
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
    if (file.locked_for_user) return [{ ...base, text: '', status: 'locked' }];
    const unchanged = this.unchanged(courseId, 'file', String(file.id), file.updated_at);
    if (unchanged) return unchanged;

    let pages;
    try {
      const data = await this.downloader.download(file);
      pages = await extractText(data, file['content-type'] ?? file.content_type ?? '', file.filename ?? file.display_name);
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
    const reusable = rows.every((row) => row.updated_at === updatedAt && ['ok', 'unsupported', 'scanned-or-empty'].includes(row.status));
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

function isForbidden(error: unknown): boolean {
  return error instanceof CanvasError && error.kind === 'forbidden';
}

function discoveryBatch(records: Resource[], listed: boolean, discovery: CourseDiscovery): ResourceBatch {
  const notes: string[] = [];
  if (!listed) notes.push('listing unavailable; followed module/content links and rechecked known items (partial coverage)');
  if (discovery.limited) notes.push('resource discovery limit reached (partial coverage)');
  return { records, complete: listed && !discovery.limited, note: notes.join('; ') || undefined };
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
