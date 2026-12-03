import { DateTime } from 'luxon';
import type {
  Announcement,
  Assignment,
  CalendarEvent,
  Course,
  FileInfo,
  Module,
  ModuleItem,
  Page,
} from './types.js';

export type CanvasErrorKind = 'auth' | 'forbidden' | 'rate' | 'network' | 'invalid';

export class CanvasError extends Error {
  constructor(
    public readonly kind: CanvasErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'CanvasError';
  }
}

// Students read these through the chat client, so they say what to do next
// in plain steps rather than naming environment variables first.
function tokenSteps(origin: string): string {
  return `Create one in Canvas: open ${origin}/profile/settings, choose "New access token" under Approved integrations, and copy it. ` +
    'In Claude Desktop, paste it under Settings > Extensions > KTH Canvas MCP > Configure. ' +
    'Elsewhere, run "npx kth-canvas-mcp setup" or set CANVAS_ACCESS_TOKEN in your MCP client configuration. Then restart the client.';
}

export function tokenMissingMessage(origin: string): string {
  return `No Canvas access token is configured. ${tokenSteps(origin)}`;
}

export function tokenRejectedMessage(origin: string): string {
  return `Canvas rejected the access token; it may have expired or been deleted. ${tokenSteps(origin)}`;
}

// Every route the application may call, as a pattern over the URL path. The
// list is deliberately explicit: a GET that is not here is refused before any
// request is made, even if Canvas would allow it. Routes that mark content as
// read (notifications, conversations, module item read markers) are excluded.
const APPROVED_PATHS: RegExp[] = [
  /^\/api\/v1\/users\/self\/profile$/,
  /^\/api\/v1\/courses$/,
  /^\/api\/v1\/courses\/\d+\/assignments$/,
  /^\/api\/v1\/courses\/\d+\/discussion_topics$/,
  /^\/api\/v1\/courses\/\d+\/modules$/,
  /^\/api\/v1\/courses\/\d+\/modules\/\d+\/items$/,
  /^\/api\/v1\/courses\/\d+\/pages$/,
  /^\/api\/v1\/courses\/\d+\/pages\/[^/]+$/,
  /^\/api\/v1\/courses\/\d+\/files$/,
  /^\/api\/v1\/courses\/\d+\/files\/\d+$/,
  /^\/api\/v1\/calendar_events$/,
];

// Query parameters Canvas may receive. Pagination links returned by Canvas
// reuse the original parameters plus `page`, so those must be included.
const APPROVED_QUERY_KEYS = new Set([
  'per_page',
  'page',
  'include[]',
  'enrollment_state',
  'context_codes[]',
  'only_announcements',
  'start_date',
  'end_date',
  'type',
  'search_term',
]);

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 4;
const MAX_PAGES = 100;
const MAX_LISTING = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface CanvasClientOptions {
  // Injected in tests so no network is touched.
  transport?: typeof fetch;
}

interface PageResult<T> {
  data: T;
  next?: string;
}

// Read-only client for the Canvas REST API. It knows only the approved GET
// routes above; there is no method to fetch an arbitrary URL.
export class CanvasClient {
  readonly origin: string;
  private readonly transport: typeof fetch;
  // Set after a 401. Further requests fail immediately instead of hammering
  // Canvas with a token that is known to be bad; a restart clears it.
  private tokenRejected = false;

  constructor(
    baseUrl: string,
    private readonly token: string,
    options: CanvasClientOptions = {},
  ) {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:') throw new Error('CANVAS_BASE_URL must use https');
    this.origin = url.origin;
    this.transport = options.transport ?? fetch;
  }

  profile(): Promise<{ id: number }> {
    return this.one<{ id: number }>('/api/v1/users/self/profile');
  }

  courses(): Promise<Course[]> {
    return this.list<Course>('/api/v1/courses?enrollment_state=active&per_page=100&include[]=syllabus_body');
  }

  assignments(courseId: number): Promise<Assignment[]> {
    return this.list<Assignment>(`/api/v1/courses/${courseId}/assignments?per_page=100`);
  }

  // The dedicated /announcements route only returns a two week window by
  // default; listing discussion topics with the announcement filter returns
  // every announcement the student can see.
  announcements(courseId: number): Promise<Announcement[]> {
    return this.list<Announcement>(
      `/api/v1/courses/${courseId}/discussion_topics?only_announcements=true&per_page=100`,
    );
  }

  modules(courseId: number): Promise<Module[]> {
    return this.list<Module>(`/api/v1/courses/${courseId}/modules?per_page=100`);
  }

  moduleItems(courseId: number, moduleId: number): Promise<ModuleItem[]> {
    return this.list<ModuleItem>(`/api/v1/courses/${courseId}/modules/${moduleId}/items?per_page=100&include[]=content_details`);
  }

  pages(courseId: number): Promise<Page[]> {
    return this.list<Page>(`/api/v1/courses/${courseId}/pages?per_page=100`);
  }

  page(courseId: number, slug: string): Promise<Page> {
    return this.one<Page>(`/api/v1/courses/${courseId}/pages/${encodeURIComponent(slug)}`);
  }

  files(courseId: number): Promise<FileInfo[]> {
    return this.list<FileInfo>(`/api/v1/courses/${courseId}/files?per_page=100`);
  }

  file(courseId: number, fileId: number): Promise<FileInfo> {
    return this.one<FileInfo>(`/api/v1/courses/${courseId}/files/${fileId}`);
  }

  // Canvas returns only today's events unless a range is given.
  calendarEvents(courseId: number, from: DateTime, to: DateTime): Promise<CalendarEvent[]> {
    const params = new URLSearchParams({
      type: 'event',
      per_page: '100',
      start_date: from.toUTC().toISODate()!,
      end_date: to.toUTC().toISODate()!,
    });
    params.append('context_codes[]', `course_${courseId}`);
    return this.list<CalendarEvent>(`/api/v1/calendar_events?${params}`);
  }

  // Builds the citation link for a resource. The canonical path is always
  // trusted; a Canvas-supplied html_url is used only when it points at this
  // Canvas origin, and its query string is dropped so signed parameters never
  // become part of a citation.
  canonicalUrl(path: string, supplied?: string): string {
    if (supplied) {
      try {
        const url = new URL(supplied);
        if (url.origin === this.origin) {
          url.search = '';
          url.hash = '';
          return url.href;
        }
      } catch {
        // Fall through to the canonical path for an unparsable URL.
      }
    }
    return new URL(path, this.origin).href;
  }

  private async one<T>(path: string): Promise<T> {
    return (await this.request<T>(path)).data;
  }

  private async list<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    const visited = new Set<string>();
    let next: string | undefined = path;
    while (next) {
      if (visited.has(next) || visited.size >= MAX_PAGES) {
        throw new CanvasError('invalid', 'Canvas pagination did not terminate');
      }
      visited.add(next);
      const page: PageResult<T[]> = await this.request<T[]>(next);
      if (!Array.isArray(page.data)) throw new CanvasError('invalid', 'Canvas returned a non-list response');
      items.push(...page.data);
      if (items.length > MAX_LISTING) throw new CanvasError('invalid', 'Canvas listing exceeded the size limit');
      next = page.next;
    }
    return items;
  }

  private approve(path: string): URL {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new CanvasError('invalid', 'Refused a request outside the Canvas origin');
    if (!APPROVED_PATHS.some((pattern) => pattern.test(url.pathname))) {
      throw new CanvasError('invalid', `Refused an unapproved Canvas route: ${url.pathname}`);
    }
    for (const key of url.searchParams.keys()) {
      if (!APPROVED_QUERY_KEYS.has(key)) throw new CanvasError('invalid', `Refused an unapproved query parameter: ${key}`);
    }
    return url;
  }

  get hasToken(): boolean {
    return this.token !== '';
  }

  private async request<T>(path: string): Promise<PageResult<T>> {
    if (!this.hasToken) throw new CanvasError('auth', tokenMissingMessage(this.origin));
    if (this.tokenRejected) throw new CanvasError('auth', tokenRejectedMessage(this.origin));
    const url = this.approve(path);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let response: Response;
      try {
        response = await this.transport(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          // A redirect could carry the bearer token somewhere unexpected.
          redirect: 'error',
        });
      } catch {
        if (attempt === MAX_ATTEMPTS) throw new CanvasError('network', 'Canvas did not respond');
        await sleep(backoff(attempt));
        continue;
      }

      if (response.status === 401) {
        this.tokenRejected = true;
        throw new CanvasError('auth', tokenRejectedMessage(this.origin));
      }
      if (response.status === 403) throw new CanvasError('forbidden', 'Canvas denied access to this resource');
      if (response.status === 404) throw new CanvasError('forbidden', 'Canvas resource not found or not visible');

      const transient = response.status === 429 || response.status >= 500;
      if (transient && attempt < MAX_ATTEMPTS) {
        await sleep(retryDelay(response.headers.get('retry-after'), attempt));
        continue;
      }
      if (!response.ok) {
        throw new CanvasError(response.status === 429 ? 'rate' : 'network', `Canvas responded with HTTP ${response.status}`);
      }

      return { data: (await response.json()) as T, next: nextLink(response.headers.get('link')) };
    }
    throw new CanvasError('network', 'Canvas request failed');
  }
}

function backoff(attempt: number): number {
  return 300 * 2 ** (attempt - 1);
}

function retryDelay(retryAfter: string | null, attempt: number): number {
  const seconds = Number(retryAfter);
  if (retryAfter && Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 10_000);
  return backoff(attempt);
}

// Canvas paginates with RFC 5988 Link headers.
export function nextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return undefined;
}
