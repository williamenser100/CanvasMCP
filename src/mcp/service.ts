import { DateTime } from 'luxon';
import { CanvasError, tokenMissingMessage, tokenRejectedMessage, type CanvasClient } from '../canvas/client.js';
import { isAuthError, type Syncer } from '../ingestion/sync.js';
import { deadlineReport } from '../retrieval/deadlines.js';
import { resourceKey, type Resource, type Store, type StoredResource } from '../storage/db.js';
import { HomeFileWriter, LocalFileError, validateFilename } from './files.js';

export const MAX_READING_CHARS = 60_000;
export const MAX_SOURCE_CHARS = 8_000;
const COURSE_TTL_MS = 5 * 60_000;

export class McpInputError extends Error {}

// Library and Canvas error text may carry request details, so only fixed
// messages are shown. Token problems get the steps to fix them.
export function publicError(error: unknown, canvas: Pick<CanvasClient, 'origin' | 'hasToken'>): string {
  if (error instanceof McpInputError || error instanceof LocalFileError) return error.message;
  if (error instanceof CanvasError && error.kind === 'auth') {
    return canvas.hasToken ? tokenRejectedMessage(canvas.origin) : tokenMissingMessage(canvas.origin);
  }
  if (error instanceof CanvasError && error.kind === 'forbidden') return 'Canvas denied access to this resource. An MCP server cannot grant additional Canvas permissions.';
  return 'The Canvas operation failed. Retry, or inspect get_cache_status for freshness and coverage.';
}

// One retrieval service and SQLite store per process, shared across MCP
// requests. Source ids are database keys, never per-chat S1/S2 handles.
export class CanvasMcpService {
  constructor(readonly canvas: CanvasClient, readonly syncer: Syncer, readonly store: Store, readonly zone: string,
    private readonly fileWriter = new HomeFileWriter()) {}

  async ensureCourses(force = false): Promise<string[]> {
    const state = this.store.syncStates().find(s => s.scope === 'courses');
    if (!force && state?.last_success && !state.last_error && Date.now() - Date.parse(state.last_success) < COURSE_TTL_MS) return [];
    try {
      await this.syncer.refreshCourses();
      return [];
    } catch (error) {
      if (isAuthError(error) || !this.store.courses().length) throw error;
      return ['Course discovery failed; using the cached course list.'];
    }
  }

  async requireCourse(courseId: number): Promise<string[]> {
    const notes = await this.ensureCourses();
    if (!this.store.course(courseId)) throw new McpInputError('No active course has that id. Call list_courses.');
    return notes;
  }

  reference(row: Resource) {
    const id = resourceKey(row);
    return { source_id: id, uri: `canvas://source/${encodeURIComponent(id)}`, course_id: row.course_id,
      type: row.type, remote_id: row.remote_id, title: row.title, url: row.url, page: row.page ?? null,
      status: row.status, updated_at: row.updated_at ?? null, fetched_at: 'fetched_at' in row ? row.fetched_at : null };
  }

  coverage(courseId?: number) {
    const scopes = this.store.syncStates().filter(s => s.scope === 'courses' || courseId === undefined || s.scope.startsWith(`${courseId}:`));
    const indexed = scopes.some(s => s.scope !== 'courses');
    return { scopes, gaps: this.store.gaps(courseId),
      note: !indexed ? 'Course material has not been indexed yet. Call refresh_cache for a course, or get_lecture_material/read_file directly.' :
        scopes.some(s => s.last_error || s.coverage.includes('partial coverage')) ?
          'The index has partial coverage or failed refreshes. Missing results do not prove the material is absent. Direct lecture/file reads can still succeed.' :
          'Results come from the local cache. Consult scope timestamps for freshness.' };
  }

  async listCourses(refresh = false) {
    const notes = await this.ensureCourses(refresh);
    return { courses: this.store.courses().map(row => ({ ...this.reference(row), has_syllabus: !!row.text })), notes };
  }

  async modules(courseId: number) {
    const notes = await this.requireCourse(courseId);
    const modules = [];
    for (const module of await this.canvas.modules(courseId)) {
      const items = (await this.canvas.moduleItems(courseId, module.id)).map(item => ({
        id: item.id, title: item.title, type: item.type, file_id: item.type === 'File' ? item.content_id : undefined,
        page_slug: item.type === 'Page' ? item.page_url : undefined,
        locked: module.state === 'locked' || item.content_details?.locked_for_user === true,
      }));
      modules.push({ id: module.id, title: module.name, items });
    }
    return { course_id: courseId, modules, notes };
  }

  async search(query: string, courseId?: number, limit = 10) {
    const notes = courseId === undefined ? await this.ensureCourses() : await this.requireCourse(courseId);
    const seen = new Set<string>();
    const hits = this.store.search(query, courseId, limit * 3).filter(row => {
      if (seen.has(row.key)) return false;
      seen.add(row.key);
      return true;
    }).slice(0, limit);
    return { results: hits.map(row => ({ ...this.reference(row), snippet: row.snippet })), notes, coverage: this.coverage(courseId) };
  }

  async readSource(id: string, offset = 0) {
    const row = this.store.get(id);
    if (!row) throw new McpInputError('That source is unavailable. Search again or read the file directly.');
    const notes = await this.requireCourse(row.course_id);
    if (offset > row.text.length) throw new McpInputError('offset exceeds this source’s text length.');
    const text = row.text.slice(offset, offset + MAX_SOURCE_CHARS);
    return { ...this.reference(row), text, offset, total_characters: row.text.length,
      next_offset: offset + text.length < row.text.length ? offset + text.length : null,
      notes: [...notes, 'This is cached text; read_file rechecks current file access and updates the cache.'] };
  }

  // Keep the entire document available in the cache; limit only the MCP
  // response. A client can continue with read_source or read_file.
  reading(rows: Resource[], notes: string[]) {
    let budget = MAX_READING_CHARS;
    let continuation: { source_id: string; offset: number } | null = null;
    const sources = [];
    for (const row of rows) {
      if (row.status !== 'ok') continue;
      if (budget <= 0) { continuation = { source_id: resourceKey(row), offset: 0 }; break; }
      const text = row.text.slice(0, budget);
      sources.push({ ...this.reference(this.store.get(resourceKey(row)) ?? row), text });
      budget -= text.length;
      if (text.length < row.text.length) {
        continuation = { source_id: resourceKey(row), offset: text.length };
        break;
      }
    }
    return { sources, continuation, notes: continuation ? [...notes, 'Response text is truncated. Continue with read_source at the returned offset, then read_file for later PDF pages.'] : notes };
  }

  async lecture(courseId: number, lecture: number) {
    const notes = await this.requireCourse(courseId);
    const result = await this.syncer.lectureMaterials(courseId, lecture);
    const files = new Map<string, Resource>();
    for (const row of result.records.filter(r => r.type === 'file')) files.set(row.remote_id, row);
    return { course_id: courseId, lecture_number: lecture,
      readable_documents: [...files.values()].map(row => ({ file_id: Number(row.remote_id), title: row.title, url: row.url })),
      ...this.reading(result.records, [...notes, ...result.notes]),
      has_document_text: files.size > 0,
      guidance: files.size ? 'Summarize the document text and cite its URLs and PDF page numbers.' : 'Module/page labels alone are not the lecture’s document content.' };
  }

  async readFile(courseId: number, fileId: number, fromPage = 1, pageCount = 10) {
    const notes = await this.requireCourse(courseId);
    const rows = await this.syncer.readFile(courseId, fileId);
    const pages = rows.filter(r => (r.page ?? 1) >= fromPage && (r.page ?? 1) < fromPage + pageCount);
    const totalPages = Math.max(0, ...rows.filter(r => r.status === 'ok').map(r => r.page ?? 1));
    if (totalPages && fromPage > totalPages) throw new McpInputError('from_page exceeds the extracted document’s page count.');
    const result = this.reading(pages, notes);
    const unreadable = rows.filter(r => r.status !== 'ok').map(r => ({ ...this.reference(r), reason: r.status }));
    return { course_id: courseId, file_id: fileId, total_pages: totalPages, from_page: fromPage,
      next_page: result.continuation ? (pages.find(r => resourceKey(r) === result.continuation!.source_id)?.page ?? 1) :
        totalPages >= fromPage + pageCount ? fromPage + pageCount : null,
      ...result, unreadable,
      limitations: 'Selectable text only; scanned/empty PDFs require OCR, which is not provided. Extraction is bounded to 300 PDF pages and 2 million characters.' };
  }

  private async saveFile(courseId: number, fileId: number, directory: string, filename?: string) {
    const { file, bytes } = await this.syncer.downloadFile(courseId, fileId);
    const name = validateFilename(filename ?? file.filename ?? file.display_name);
    return { course_id: courseId, file_id: fileId, filename: name,
      ...await this.fileWriter.save(directory, name, bytes),
      url: this.canvas.canonicalUrl(`/courses/${courseId}/files/${fileId}`) };
  }

  async downloadFile(courseId: number, fileId: number, destination: string, filename?: string) {
    if (filename !== undefined) validateFilename(filename);
    const notes = await this.requireCourse(courseId);
    const directory = await this.fileWriter.directory(destination);
    return { ...await this.saveFile(courseId, fileId, directory, filename), notes };
  }

  async downloadFiles(courseId: number, fileIds: number[], destination: string) {
    const notes = await this.requireCourse(courseId);
    const directory = await this.fileWriter.directory(destination);
    const results = [];
    let stopped = false;
    // Bound memory to one file and avoid flooding Canvas with a large batch.
    for (const fileId of fileIds) {
      try {
        if (stopped) throw new McpInputError('Not attempted because Canvas rejected the access token. See the error for the first failed file.');
        results.push({ status: 'downloaded' as const, ...await this.saveFile(courseId, fileId, directory) });
      } catch (error) {
        results.push({ file_id: fileId, status: 'failed' as const, error: publicError(error, this.canvas) });
        if (isAuthError(error)) stopped = true;
      }
    }
    const downloaded = results.filter(r => r.status === 'downloaded').length;
    return { course_id: courseId, destination_dir: directory, downloaded_count: downloaded,
      failed_count: results.length - downloaded, results, notes };
  }

  async assignments(courseId: number | undefined, from?: string, to?: string) {
    const notes = courseId === undefined ? await this.ensureCourses() : await this.requireCourse(courseId);
    const { start, end } = this.range(from, to);
    const report = await deadlineReport(this.store, this.syncer, courseId, start, end);
    const item = (row: StoredResource) => ({ ...this.reference(row), due_at: row.due_at, unlock_at: row.unlock_at, lock_at: row.lock_at });
    return { timezone: this.zone, from: start.toISODate(), to: end.minus({ days: 1 }).toISODate(),
      dated: report.dated.map(item), undated: report.undated.map(item), stale: report.stale, notes };
  }

  async announcements(courseId?: number, limit = 5) {
    const notes = courseId === undefined ? await this.ensureCourses() : await this.requireCourse(courseId);
    return { announcements: this.store.announcements(courseId, limit).map(row => ({ ...this.reference(row), text: row.text.slice(0, 2000) })), notes, coverage: this.coverage(courseId) };
  }

  range(from?: string, to?: string) {
    const start = (from ? DateTime.fromISO(from, { zone: this.zone }) : DateTime.now().setZone(this.zone)).startOf('day');
    const last = to ? DateTime.fromISO(to, { zone: this.zone }).startOf('day') : start.plus({ days: 14 });
    if (!start.isValid || !last.isValid || last < start || last.diff(start, 'days').days > 366) {
      throw new McpInputError('Use valid YYYY-MM-DD dates, with to >= from and a range of at most 366 days.');
    }
    return { start, end: last.plus({ days: 1 }) };
  }

  async calendar(courseId: number | undefined, from?: string, to?: string) {
    const notes = courseId === undefined ? await this.ensureCourses() : await this.requireCourse(courseId);
    const { start, end } = this.range(from, to);
    return { timezone: this.zone, events: this.store.calendarEvents(courseId, start.toUTC().toISO()!, end.toUTC().toISO()!)
      .map(row => ({ ...this.reference(row), start_at: row.start_at, end_at: row.end_at })), notes, coverage: this.coverage(courseId) };
  }

  async refresh(courseId?: number) {
    if (courseId !== undefined) await this.requireCourse(courseId);
    const summary = courseId === undefined ? await this.syncer.sync() : await this.syncer.refreshCourse(courseId);
    return { ...summary, coverage: this.coverage(courseId) };
  }
}
