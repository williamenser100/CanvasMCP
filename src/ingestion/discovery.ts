import { load } from 'cheerio';

export const MAX_DISCOVERED_RESOURCES = 1_000;

export interface LinkedResource {
  title: string;
  locked?: boolean;
}

// Extract only identifiers for approved Canvas routes. HTML never supplies a
// fetch URL: external hosts, other courses, query tokens, and arbitrary paths
// cannot reach the client or downloader.
export class CourseDiscovery {
  readonly pages = new Map<string, LinkedResource>();
  readonly files = new Map<number, LinkedResource>();
  limited = false;

  constructor(private readonly origin: string, private readonly courseId: number) {}

  page(slug: string, title = slug, locked = false): void {
    if (!slug || slug.length > 512 || /[\\/]/.test(slug) || [...slug].some(c => c.charCodeAt(0) < 32) || slug === '.' || slug === '..') return;
    this.add(this.pages, slug, { title, locked });
  }

  file(id: number, title = `File ${id}`, locked = false): void {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    this.add(this.files, id, { title, locked });
  }

  html(html: string, basePath: string): void {
    const $ = load(html);
    $('[href], [src], [data-api-endpoint]').each((_index, element) => {
      const node = $(element);
      const title = node.text().trim().slice(0, 300) || node.attr('alt');
      for (const attribute of ['href', 'src', 'data-api-endpoint']) {
        const value = node.attr(attribute);
        if (value) this.link(value, basePath, title);
      }
    });
  }

  link(value: string, basePath: string, title?: string): void {
    let url: URL;
    try {
      url = new URL(value, new URL(basePath, this.origin));
    } catch {
      return;
    }
    if (url.origin !== this.origin || url.username || url.password) return;
    const page = url.pathname.match(/^\/(?:api\/v1\/)?courses\/(\d+)\/pages\/([^/]+)\/?$/);
    if (page && Number(page[1]) === this.courseId) {
      try { this.page(decodeURIComponent(page[2]!), title); } catch { /* Invalid encoded link. */ }
      return;
    }
    const scopedFile = url.pathname.match(/^\/(?:api\/v1\/)?courses\/(\d+)\/files\/(\d+)(?:\/(?:download|preview))?\/?$/);
    if (scopedFile) {
      if (Number(scopedFile[1]) === this.courseId) this.file(Number(scopedFile[2]), title);
      return;
    }
    const file = url.pathname.match(/^\/(?:api\/v1\/)?files\/(\d+)(?:\/(?:download|preview))?\/?$/);
    // Unscoped Canvas links are resolved through the course-scoped metadata
    // endpoint, which verifies access and the file's course membership.
    if (file) this.file(Number(file[1]), title);
  }

  private add<K>(map: Map<K, LinkedResource>, key: K, value: LinkedResource): void {
    const previous = map.get(key);
    if (previous) {
      if (value.locked) previous.locked = true;
      return;
    }
    if (map.size >= MAX_DISCOVERED_RESOURCES) {
      this.limited = true;
      return;
    }
    map.set(key, value);
  }
}
