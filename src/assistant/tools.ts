import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Syncer } from '../ingestion/sync.js';
import { deadlineReport, formatInstant } from '../retrieval/deadlines.js';
import type { Store, StoredResource } from '../storage/db.js';
import type { ToolDefinition } from './provider.js';

// The model's entire view of Canvas is the six tools below. Each one reads
// from the local store (deadline lookups refresh assignments first), takes
// validated arguments, and hands back plain text. There is no tool that takes
// a URL, a path, or a query string that reaches Canvas directly.

export const MAX_SOURCE_CHARS = 8_000;
const MAX_SNIPPET_CHARS = 320;
const MAX_ANNOUNCEMENT_CHARS = 700;
const MAX_UNDATED = 15;

export interface SourceRef {
  id: string;
  key: string;
  title: string;
  url: string;
  course: string;
  page: number | null;
}

// Every resource shown to the model is registered here under a stable id
// (S1, S2, ...). Citations in the answer are accepted only if they name one
// of these ids, so the model cannot cite something it never saw.
export class SourceRegistry {
  private readonly byKey = new Map<string, SourceRef>();
  private readonly byId = new Map<string, SourceRef>();

  register(row: StoredResource, courseTitle: string): SourceRef {
    const existing = this.byKey.get(row.key);
    if (existing) return existing;
    const ref: SourceRef = {
      id: `S${this.byId.size + 1}`,
      key: row.key,
      title: row.title,
      url: row.url,
      course: courseTitle,
      page: row.page ?? null,
    };
    this.byKey.set(row.key, ref);
    this.byId.set(ref.id, ref);
    return ref;
  }

  get(id: string): SourceRef | undefined {
    return this.byId.get(id);
  }
}

export interface ToolContext {
  store: Store;
  syncer: Syncer;
  zone: string;
  now: DateTime;
  sources: SourceRegistry;
}

export interface ToolOutcome {
  content: string;
  isError?: boolean;
}

const courseIdSchema = z.number().int().positive().optional().describe('Canvas course id from list_courses. Omit for all courses.');
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

const schemas = {
  list_courses: z.object({}),
  get_assignments: z.object({
    course_id: courseIdSchema,
    from: dateSchema.optional().describe('First day (inclusive), YYYY-MM-DD in the user timezone. Defaults to today.'),
    to: dateSchema.optional().describe('Last day (inclusive). Defaults to 14 days after from.'),
  }),
  get_announcements: z.object({
    course_id: courseIdSchema,
    limit: z.number().int().min(1).max(10).optional(),
  }),
  get_calendar_events: z.object({
    course_id: courseIdSchema,
    from: dateSchema.optional().describe('Defaults to today.'),
    to: dateSchema.optional().describe('Defaults to 14 days after from.'),
  }),
  search_course_content: z.object({
    query: z.string().min(2).max(300).describe('Keywords to look for. Distinctive nouns work best.'),
    course_id: courseIdSchema,
  }),
  get_source: z.object({
    source_id: z.string().regex(/^S\d+$/).describe('A source id such as S3 returned by another tool.'),
  }),
};

export type ToolName = keyof typeof schemas;

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'list_courses',
    description: 'List the active Canvas courses with their ids, titles, and whether a syllabus is available.',
    inputSchema: z.toJSONSchema(schemas.list_courses),
  },
  {
    name: 'get_assignments',
    description:
      'Assignments with due dates inside a date range, plus assignments without a due date. Refreshes from Canvas first, so use it for any deadline question. Dates are in the user timezone; due dates and availability (lock) dates are reported separately.',
    inputSchema: z.toJSONSchema(schemas.get_assignments),
  },
  {
    name: 'get_announcements',
    description: 'Most recent announcements, newest first, with the beginning of each message.',
    inputSchema: z.toJSONSchema(schemas.get_announcements),
  },
  {
    name: 'get_calendar_events',
    description: 'Course calendar events (lectures, labs, seminars) inside a date range.',
    inputSchema: z.toJSONSchema(schemas.get_calendar_events),
  },
  {
    name: 'search_course_content',
    description:
      'Keyword search across syllabus text, assignment instructions, announcements, pages, module listings, and indexed files. Returns short snippets with source ids; call get_source to read a full source.',
    inputSchema: z.toJSONSchema(schemas.search_course_content),
  },
  {
    name: 'get_source',
    description: 'Full text of a source previously returned by a search or listing, by its source id.',
    inputSchema: z.toJSONSchema(schemas.get_source),
  },
];

export async function executeTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  if (!(name in schemas)) return { content: `Unknown tool: ${name}`, isError: true };
  const schema = schemas[name as ToolName];
  const parsed = schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return { content: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`, isError: true };
  }
  const input = parsed.data as Record<string, unknown>;
  const courseId = input.course_id as number | undefined;
  if (courseId !== undefined && !ctx.store.course(courseId)) {
    return { content: `No active course has id ${courseId}. Call list_courses.`, isError: true };
  }

  switch (name as ToolName) {
    case 'list_courses':
      return listCourses(ctx);
    case 'get_assignments':
      return getAssignments(ctx, courseId, input.from as string | undefined, input.to as string | undefined);
    case 'get_announcements':
      return getAnnouncements(ctx, courseId, (input.limit as number | undefined) ?? 5);
    case 'get_calendar_events':
      return getCalendarEvents(ctx, courseId, input.from as string | undefined, input.to as string | undefined);
    case 'search_course_content':
      return searchCourseContent(ctx, input.query as string, courseId);
    case 'get_source':
      return getSource(ctx, input.source_id as string);
  }
}

function courseTitle(ctx: ToolContext, courseId: number): string {
  return ctx.store.course(courseId)?.title ?? `course ${courseId}`;
}

function listCourses(ctx: ToolContext): ToolOutcome {
  const courses = ctx.store.courses();
  if (!courses.length) return { content: 'No courses have been synced yet.' };
  const lines = courses.map((course) => {
    const ref = ctx.sources.register(course, course.title);
    const syllabus = course.text ? 'syllabus text available' : 'no syllabus text';
    return `- id ${course.course_id}: ${course.title} [${ref.id}] (${syllabus})`;
  });
  return { content: lines.join('\n') };
}

function range(ctx: ToolContext, from?: string, to?: string): { start: DateTime; end: DateTime } {
  const start = from ? DateTime.fromISO(from, { zone: ctx.zone }).startOf('day') : ctx.now.setZone(ctx.zone).startOf('day');
  const end = to ? DateTime.fromISO(to, { zone: ctx.zone }).endOf('day') : start.plus({ days: 14 }).endOf('day');
  return { start, end };
}

async function getAssignments(ctx: ToolContext, courseId: number | undefined, from?: string, to?: string): Promise<ToolOutcome> {
  const { start, end } = range(ctx, from, to);
  const report = await deadlineReport(ctx.store, ctx.syncer, courseId, start, end);
  const lines: string[] = [];
  lines.push(`Assignments due ${start.toISODate()} to ${end.toISODate()} (${ctx.zone}):`);
  if (!report.dated.length) lines.push('- none');
  for (const a of report.dated) {
    const ref = ctx.sources.register(a, courseTitle(ctx, a.course_id));
    const lock = a.lock_at ? `; closes ${formatInstant(a.lock_at, ctx.zone)}` : '';
    lines.push(`- ${a.title} (${ref.course}) due ${formatInstant(a.due_at!, ctx.zone)}${lock} [${ref.id}]`);
  }
  if (report.undated.length) {
    lines.push(`Assignments without a due date (${report.undated.length}):`);
    for (const a of report.undated.slice(0, MAX_UNDATED)) {
      const ref = ctx.sources.register(a, courseTitle(ctx, a.course_id));
      lines.push(`- ${a.title} (${ref.course}) [${ref.id}]`);
    }
  }
  for (const stale of report.stale) {
    lines.push(`Note: refreshing ${stale.scope} failed; values are from ${stale.lastSuccess ?? 'no earlier sync'}.`);
  }
  return { content: lines.join('\n') };
}

function getAnnouncements(ctx: ToolContext, courseId: number | undefined, limit: number): ToolOutcome {
  const rows = ctx.store.announcements(courseId, limit);
  if (!rows.length) return { content: 'No announcements are stored for that scope.' };
  const lines = rows.map((row) => {
    const ref = ctx.sources.register(row, courseTitle(ctx, row.course_id));
    const posted = row.updated_at ? formatInstant(row.updated_at, ctx.zone) : 'date unknown';
    return `- ${row.title} (${ref.course}, ${posted}) [${ref.id}]: ${row.text.slice(0, MAX_ANNOUNCEMENT_CHARS)}`;
  });
  return { content: lines.join('\n') };
}

function getCalendarEvents(ctx: ToolContext, courseId: number | undefined, from?: string, to?: string): ToolOutcome {
  const { start, end } = range(ctx, from, to);
  const rows = ctx.store.calendarEvents(courseId, start.toUTC().toISO()!, end.toUTC().toISO()!);
  if (!rows.length) return { content: `No calendar events between ${start.toISODate()} and ${end.toISODate()}.` };
  const lines = rows.map((row) => {
    const ref = ctx.sources.register(row, courseTitle(ctx, row.course_id));
    const when = row.start_at ? formatInstant(row.start_at, ctx.zone) : 'time unknown';
    const detail = row.text ? `: ${row.text.slice(0, MAX_SNIPPET_CHARS)}` : '';
    return `- ${when} ${row.title} (${ref.course}) [${ref.id}]${detail}`;
  });
  return { content: lines.join('\n') };
}

function searchCourseContent(ctx: ToolContext, query: string, courseId?: number): ToolOutcome {
  const hits = ctx.store.search(query, courseId, 8);
  if (!hits.length) return { content: 'No indexed content matched those keywords. Try different or fewer words.' };
  const lines = hits.map((hit) => {
    const ref = ctx.sources.register(hit, courseTitle(ctx, hit.course_id));
    const page = hit.page ? `, page ${hit.page}` : '';
    return `[${ref.id}] ${hit.title} (${ref.course}, ${hit.type}${page}): ${hit.snippet.slice(0, MAX_SNIPPET_CHARS)}`;
  });
  return { content: lines.join('\n') };
}

function getSource(ctx: ToolContext, sourceId: string): ToolOutcome {
  const ref = ctx.sources.get(sourceId);
  if (!ref) return { content: `Source ${sourceId} has not been returned by any tool in this conversation.`, isError: true };
  const row = ctx.store.get(ref.key);
  if (!row) return { content: `Source ${sourceId} is no longer available.`, isError: true };
  const page = row.page ? ` (page ${row.page})` : '';
  const text = row.text ? row.text.slice(0, MAX_SOURCE_CHARS) : '(no text content)';
  return { content: `[${ref.id}] ${row.title}${page}, ${ref.course}:\n${text}` };
}
