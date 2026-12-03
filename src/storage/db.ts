import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { chunkText } from '../ingestion/extract.js';

// node:sqlite is built into Node, so the server ships without a native module
// and runs on the Node runtime bundled with Claude Desktop on every platform.
// Node prints an ExperimentalWarning the first time it loads; that warning is
// noise in client logs, so it is filtered here and only here before loading.
function loadSqlite(): typeof import('node:sqlite') {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes('SQLite')) return;
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try { return process.getBuiltinModule('node:sqlite'); }
  finally { process.emitWarning = emit; }
}
const { DatabaseSync: Database } = loadSqlite();

export type ResourceType = 'course' | 'assignment' | 'announcement' | 'page' | 'module' | 'file' | 'calendar';

// Why a resource has no searchable text. `ok` rows are indexed; everything
// else is kept so `status` can report the coverage gap.
export type ResourceStatus =
  | 'ok'
  | 'locked'
  | 'unsupported'
  | 'scanned-or-empty'
  | 'failed'
  | 'inaccessible'
  | 'removed';

export interface Resource {
  course_id: number;
  type: ResourceType;
  remote_id: string;
  title: string;
  url: string;
  text: string;
  status: ResourceStatus;
  updated_at?: string | null;
  page?: number | null;
  due_at?: string | null;
  unlock_at?: string | null;
  lock_at?: string | null;
  start_at?: string | null;
  end_at?: string | null;
}

export interface StoredResource extends Resource {
  key: string;
  fetched_at: string;
  hash: string;
}

export interface SearchHit extends StoredResource {
  snippet: string;
}

export interface SyncState {
  scope: string;
  last_success: string | null;
  last_error: string | null;
  error_message: string | null;
  coverage: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS resources (
  key TEXT PRIMARY KEY,
  course_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT,
  fetched_at TEXT NOT NULL,
  hash TEXT NOT NULL,
  page INTEGER,
  due_at TEXT,
  unlock_at TEXT,
  lock_at TEXT,
  start_at TEXT,
  end_at TEXT
);
CREATE INDEX IF NOT EXISTS resources_by_course ON resources (course_id, type, status);
CREATE INDEX IF NOT EXISTS resources_by_remote ON resources (course_id, type, remote_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5 (key UNINDEXED, course_id UNINDEXED, text);
CREATE TABLE IF NOT EXISTS sync_state (
  scope TEXT PRIMARY KEY,
  last_success TEXT,
  last_error TEXT,
  error_message TEXT,
  coverage TEXT NOT NULL DEFAULT ''
);
`;

// Only rows whose course is still an active, visible course take part in
// answers, so content from a course that disappeared cannot resurface.
const ACTIVE_COURSE = `EXISTS (SELECT 1 FROM resources c WHERE c.type = 'course' AND c.status = 'ok' AND c.course_id = r.course_id)`;

export function resourceKey(r: Pick<Resource, 'course_id' | 'type' | 'remote_id' | 'page'>): string {
  return `${r.course_id}:${r.type}:${r.remote_id}:${r.page ?? 0}`;
}

export class Store {
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(SCHEMA);
  }

  // Rows come back as plain objects so callers can compare and spread them
  // like any other value.
  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params).map(row => ({ ...row }) as T);
  }

  private one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row ? ({ ...row } as T) : undefined;
  }

  close(): void {
    this.db.close();
  }

  // Nested calls become savepoints, so an inner failure rolls back only its
  // own writes and the outer transaction decides what is committed.
  transaction<T>(work: () => T): T {
    const savepoint = `s${this.depth}`;
    this.db.exec(this.depth === 0 ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
    this.depth++;
    try {
      const result = work();
      this.depth--;
      this.db.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.depth--;
      this.db.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    }
  }

  upsert(resource: Resource): void {
    const key = resourceKey(resource);
    const hash = createHash('sha256').update(resource.text).digest('hex');
    const prior = this.one<{ hash: string; status: ResourceStatus }>('SELECT hash, status FROM resources WHERE key = ?', key);

    this.db
      .prepare(
        `INSERT INTO resources (key, course_id, type, remote_id, title, url, text, status, updated_at, fetched_at, hash, page, due_at, unlock_at, lock_at, start_at, end_at)
         VALUES (@key, @course_id, @type, @remote_id, @title, @url, @text, @status, @updated_at, @fetched_at, @hash, @page, @due_at, @unlock_at, @lock_at, @start_at, @end_at)
         ON CONFLICT (key) DO UPDATE SET
           title = excluded.title, url = excluded.url, text = excluded.text, status = excluded.status,
           updated_at = excluded.updated_at, fetched_at = excluded.fetched_at, hash = excluded.hash, page = excluded.page,
           due_at = excluded.due_at, unlock_at = excluded.unlock_at, lock_at = excluded.lock_at,
           start_at = excluded.start_at, end_at = excluded.end_at`,
      )
      .run({
        key,
        course_id: resource.course_id,
        type: resource.type,
        remote_id: resource.remote_id,
        title: resource.title,
        url: resource.url,
        text: resource.text,
        status: resource.status,
        updated_at: resource.updated_at ?? null,
        fetched_at: new Date().toISOString(),
        hash,
        page: resource.page ?? null,
        due_at: resource.due_at ?? null,
        unlock_at: resource.unlock_at ?? null,
        lock_at: resource.lock_at ?? null,
        start_at: resource.start_at ?? null,
        end_at: resource.end_at ?? null,
      });

    // The index is rebuilt only when the text or status changed, which keeps
    // routine re-syncs of unchanged content cheap.
    const changed = !prior || prior.hash !== hash || prior.status !== resource.status;
    if (changed) {
      this.db.prepare('DELETE FROM chunks WHERE key = ?').run(key);
      if (resource.status === 'ok') {
        const insert = this.db.prepare('INSERT INTO chunks (key, course_id, text) VALUES (?, ?, ?)');
        for (const chunk of chunkText(resource.text)) insert.run(key, resource.course_id, chunk);
      }
    }
  }

  // Marks every row of this type (within one course, or globally for courses)
  // that was not part of a complete listing as removed. Callers invoke this
  // only after a listing succeeded, so a failed sync never removes anything.
  reconcile(courseId: number | undefined, type: ResourceType, presentKeys: Set<string>, remoteIds?: Set<string>): number {
    const rows = this.all<{ key: string; remote_id: string }>(
      `SELECT key, remote_id FROM resources WHERE type = ? AND status != 'removed' ${courseId === undefined ? '' : 'AND course_id = ?'}`,
      ...(courseId === undefined ? [type] : [type, courseId]),
    );
    const markRemoved = this.db.prepare(`UPDATE resources SET status = 'removed' WHERE key = ?`);
    const dropChunks = this.db.prepare('DELETE FROM chunks WHERE key = ?');
    let removed = 0;
    for (const row of rows) {
      // A partial discovery can replace one refreshed object's chunks, but
      // cannot establish that an unrelated object has disappeared.
      if (remoteIds && !remoteIds.has(row.remote_id)) continue;
      if (presentKeys.has(row.key)) continue;
      markRemoved.run(row.key);
      dropChunks.run(row.key);
      removed++;
    }
    return removed;
  }

  // All rows previously stored for one remote object (a file has one row per
  // page). Used to skip re-downloading content whose remote timestamp is
  // unchanged.
  existing(courseId: number, type: ResourceType, remoteId: string): StoredResource[] {
    return this.all<StoredResource>(
      `SELECT * FROM resources WHERE course_id = ? AND type = ? AND remote_id = ? AND status != 'removed' ORDER BY page`,
      courseId, type, remoteId,
    );
  }

  knownResources(courseId: number, type: ResourceType): { remote_id: string; title: string }[] {
    return this.all<{ remote_id: string; title: string }>(`SELECT DISTINCT remote_id, title FROM resources WHERE course_id = ? AND type = ? AND status != 'removed'`, courseId, type);
  }

  recordSync(scope: string, outcome: { ok: true; coverage: string } | { ok: false; message: string }): void {
    const now = new Date().toISOString();
    if (outcome.ok) {
      this.db
        .prepare(
          `INSERT INTO sync_state (scope, last_success, last_error, error_message, coverage) VALUES (?, ?, NULL, NULL, ?)
           ON CONFLICT (scope) DO UPDATE SET last_success = excluded.last_success, last_error = NULL, error_message = NULL, coverage = excluded.coverage`,
        )
        .run(scope, now, outcome.coverage);
    } else {
      // A failure keeps last_success and coverage from the previous run so the
      // user can see how old the retained data is.
      this.db
        .prepare(
          `INSERT INTO sync_state (scope, last_success, last_error, error_message, coverage) VALUES (?, NULL, ?, ?, '')
           ON CONFLICT (scope) DO UPDATE SET last_error = excluded.last_error, error_message = excluded.error_message`,
        )
        .run(scope, now, outcome.message.slice(0, 300));
    }
  }

  syncStates(): SyncState[] {
    return this.all<SyncState>('SELECT * FROM sync_state ORDER BY scope');
  }

  courses(): StoredResource[] {
    return this.all<StoredResource>(`SELECT * FROM resources r WHERE type = 'course' AND status = 'ok' ORDER BY title`);
  }

  course(courseId: number): StoredResource | undefined {
    return this.one<StoredResource>(`SELECT * FROM resources r WHERE type = 'course' AND status = 'ok' AND course_id = ?`, courseId);
  }

  assignments(courseId?: number): StoredResource[] {
    return this.all<StoredResource>(`SELECT * FROM resources r WHERE type = 'assignment' AND status = 'ok' AND ${ACTIVE_COURSE}
         ${courseId === undefined ? '' : 'AND course_id = ?'} ORDER BY due_at IS NULL, due_at, title`, ...(courseId === undefined ? [] : [courseId]));
  }

  announcements(courseId?: number, limit = 20): StoredResource[] {
    return this.all<StoredResource>(`SELECT * FROM resources r WHERE type = 'announcement' AND status = 'ok' AND ${ACTIVE_COURSE}
         ${courseId === undefined ? '' : 'AND course_id = ?'} ORDER BY updated_at DESC LIMIT ?`, ...(courseId === undefined ? [limit] : [courseId, limit]));
  }

  calendarEvents(courseId: number | undefined, fromIso: string, toIso: string): StoredResource[] {
    return this.all<StoredResource>(`SELECT * FROM resources r WHERE type = 'calendar' AND status = 'ok' AND ${ACTIVE_COURSE}
         AND start_at >= ? AND start_at < ? ${courseId === undefined ? '' : 'AND course_id = ?'} ORDER BY start_at`, ...(courseId === undefined ? [fromIso, toIso] : [fromIso, toIso, courseId]));
  }

  // Keyword search over indexed chunks. Terms are OR-ed and ranked with bm25,
  // so a question only needs to share a few distinctive words with a source.
  search(query: string, courseId?: number, limit = 8): SearchHit[] {
    const words = query.match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    const terms = [...new Set(words.map((w) => w.toLowerCase()))].slice(0, 12).map((w) => `"${w}"`);
    if (!terms.length) return [];
    const match = terms.join(' OR ');
    return this.all<SearchHit>(`SELECT r.*, snippet(chunks, 2, '', '', '…', 30) AS snippet
         FROM chunks JOIN resources r ON r.key = chunks.key
         WHERE chunks MATCH ? AND r.status = 'ok' AND ${ACTIVE_COURSE} ${courseId === undefined ? '' : 'AND r.course_id = ?'}
         ORDER BY bm25(chunks) LIMIT ?`, ...(courseId === undefined ? [match, limit] : [match, courseId, limit]));
  }

  get(key: string): StoredResource | undefined {
    return this.one<StoredResource>(`SELECT * FROM resources r WHERE key = ? AND status = 'ok'`, key);
  }

  // Count of non-ok rows per status for one course, for coverage reporting.
  gaps(courseId?: number): Record<string, number> {
    const rows = this.all<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM resources WHERE status NOT IN ('ok', 'removed') ${courseId === undefined ? '' : 'AND course_id = ?'} GROUP BY status`, ...(courseId === undefined ? [] : [courseId]));
    return Object.fromEntries(rows.map((row) => [row.status, row.n]));
  }
}
