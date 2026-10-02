import { App } from '@slack/bolt';
import { DateTime } from 'luxon';
import type { Answerer } from '../assistant/answer.js';
import type { ChatMessage } from '../assistant/provider.js';
import { ModelProviderError } from '../assistant/provider.js';
import { CanvasError, TOKEN_INVALID_MESSAGE } from '../canvas/client.js';
import type { Syncer, SyncSummary } from '../ingestion/sync.js';
import { describeError, log } from '../logger.js';
import { deadlineReport, formatInstant, weekWindow } from '../retrieval/deadlines.js';
import type { Store } from '../storage/db.js';

export const SLACK_MESSAGE_LIMIT = 3_500;
const DEDUPE_TTL_MS = 60 * 60 * 1000;
const HISTORY_TTL_MS = 60 * 60 * 1000;
const HISTORY_TURNS = 6;

export interface IncomingMessage {
  team?: string;
  user?: string;
  channel_type?: string;
  subtype?: string;
  bot_id?: string;
}

// The single gate in front of everything: only an unedited, human-authored
// message from the allowed user in the allowed workspace, sent in a direct
// message, is handled. Everything else is silently ignored.
export function authorized(event: IncomingMessage, allowedTeam: string, allowedUser: string): boolean {
  return (
    event.team === allowedTeam &&
    event.user === allowedUser &&
    event.channel_type === 'im' &&
    event.subtype === undefined &&
    event.bot_id === undefined
  );
}

export function escapeSlack(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Splits long replies at line breaks so no Slack message exceeds the limit
// and no text is lost.
export function splitMessage(text: string, max = SLACK_MESSAGE_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

// Remembers recent event ids so a Slack redelivery does not produce a second
// answer or a second model call.
export class EventDeduplicator {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs = DEDUPE_TTL_MS) {}

  isDuplicate(id: string, now = Date.now()): boolean {
    for (const [key, at] of this.seen) if (now - at > this.ttlMs) this.seen.delete(key);
    if (this.seen.has(id)) return true;
    this.seen.set(id, now);
    return false;
  }
}

// Short, in-memory conversation history per DM thread. Nothing is persisted.
class ThreadHistory {
  private readonly threads = new Map<string, { at: number; messages: ChatMessage[] }>();

  get(threadKey: string, now = Date.now()): ChatMessage[] {
    const entry = this.threads.get(threadKey);
    if (!entry || now - entry.at > HISTORY_TTL_MS) return [];
    return entry.messages;
  }

  append(threadKey: string, exchange: ChatMessage[], now = Date.now()): void {
    for (const [key, entry] of this.threads) if (now - entry.at > HISTORY_TTL_MS) this.threads.delete(key);
    const messages = [...this.get(threadKey, now), ...exchange].slice(-HISTORY_TURNS * 2);
    this.threads.set(threadKey, { at: now, messages });
  }
}

export interface SlackDependencies {
  botToken: string;
  appToken: string;
  allowedTeam: string;
  allowedUser: string;
  zone: string;
  store: Store;
  syncer: Syncer;
  answerer: Answerer;
}

const HELP = [
  'Ask me about your Canvas courses, for example "what is due this week?", "what should I prepare for the next lab in DD1337?", or "summarize the latest announcements".',
  'Commands: `help`, `courses`, `status`, `deadlines`, `refresh`.',
  'Canvas access is read only. Answers link to their Canvas sources; check the link for anything that matters.',
].join('\n');

export function createSlackApp(deps: SlackDependencies): App {
  const app = new App({ token: deps.botToken, appToken: deps.appToken, socketMode: true });
  const commands = new CommandHandler(deps);
  const dedupe = new EventDeduplicator();
  const history = new ThreadHistory();
  // Questions are answered one at a time so answers arrive in order.
  let queue: Promise<void> = Promise.resolve();

  app.event('message', async ({ event, body, client }) => {
    const message = event as IncomingMessage & { text?: string; ts: string; thread_ts?: string; channel: string };
    const envelope = body as { team_id?: string; event_id?: string };
    if (!authorized({ ...message, team: message.team ?? envelope.team_id }, deps.allowedTeam, deps.allowedUser)) return;
    const text = message.text?.trim();
    if (!text) return;
    if (dedupe.isDuplicate(envelope.event_id ?? `${message.channel}:${message.ts}`)) return;

    const thread = message.thread_ts ?? message.ts;
    const threadKey = `${message.channel}:${thread}`;
    const post = async (reply: string) => {
      for (const part of splitMessage(reply)) {
        await client.chat.postMessage({ channel: message.channel, thread_ts: thread, text: part, unfurl_links: false, unfurl_media: false });
      }
    };

    queue = queue
      .then(async () => {
        const command = await commands.handle(text, post);
        if (command !== undefined) {
          await post(command);
          return;
        }
        const answer = await deps.answerer.answer(text, history.get(threadKey));
        history.append(threadKey, answer.exchange);
        await post(answer.text);
      })
      .catch(async (error: unknown) => {
        log.error('message.failed', { error: describeError(error) });
        await post(userFacingError(error)).catch(() => log.error('reply.failed'));
      });
  });

  return app;
}

// Deterministic commands answered without the model.
export class CommandHandler {
  constructor(private readonly deps: Pick<SlackDependencies, 'store' | 'syncer' | 'zone'>) {}

  // Returns the reply for a command, or undefined when the text is a question
  // for the model. `notify` posts progress for long-running commands.
  async handle(text: string, notify: (message: string) => Promise<void>): Promise<string | undefined> {
    switch (text.toLowerCase().replace(/[!?.]+$/, '')) {
      case 'help':
        return HELP;
      case 'courses':
        return this.courses();
      case 'status':
        return this.status();
      case 'deadlines':
      case 'due':
        return this.deadlines();
      case 'refresh':
        return this.refresh(notify);
      default:
        return undefined;
    }
  }

  private courses(): string {
    const courses = this.deps.store.courses();
    if (!courses.length) return 'No courses are synced yet. Send `status` to see whether a sync has run.';
    return courses.map((course) => `- <${course.url}|${escapeSlack(course.title)}>`).join('\n');
  }

  private status(): string {
    const { store, syncer, zone } = this.deps;
    const states = store.syncStates();
    if (!states.length) return 'No sync has completed yet.';
    const titles = new Map(store.courses().map((course) => [String(course.course_id), course.title]));
    const lines = states.map((state) => {
      const [courseId, group] = state.scope.split(':');
      const label = group ? `${escapeSlack(titles.get(courseId!) ?? `course ${courseId}`)} / ${group}` : 'courses';
      const when = state.last_success ? formatInstant(state.last_success, zone) : 'never';
      const failed = state.last_error ? ` *(last attempt failed: ${escapeSlack(state.error_message ?? 'unknown error')})*` : '';
      const coverage = state.coverage ? `; ${escapeSlack(state.coverage)}` : '';
      return `- ${label}: synced ${when}${coverage}${failed}`;
    });
    if (syncer.running) lines.unshift('_A sync is running now._');
    return lines.join('\n');
  }

  private async deadlines(): Promise<string> {
    const { store, syncer, zone } = this.deps;
    const now = DateTime.now().setZone(zone);
    const { start, end } = weekWindow(now);
    const report = await deadlineReport(store, syncer, undefined, start, end);
    const titles = new Map(store.courses().map((course) => [course.course_id, course.title]));
    const lines: string[] = [];
    lines.push(`*Due this week* (${start.toFormat('d LLL')} to ${end.minus({ days: 1 }).toFormat('d LLL')}, ${zone}):`);
    if (!report.dated.length) lines.push('- nothing with a due date this week');
    for (const a of report.dated) {
      const lock = a.lock_at ? `, closes ${formatInstant(a.lock_at, zone)}` : '';
      lines.push(`- <${a.url}|${escapeSlack(a.title)}> (${escapeSlack(titles.get(a.course_id) ?? '')}) due ${formatInstant(a.due_at!, zone)}${lock}`);
    }
    if (report.undated.length) {
      lines.push(`*Without a due date* (${report.undated.length}):`);
      for (const a of report.undated.slice(0, 10)) {
        lines.push(`- <${a.url}|${escapeSlack(a.title)}> (${escapeSlack(titles.get(a.course_id) ?? '')})`);
      }
    }
    for (const stale of report.stale) {
      const when = stale.lastSuccess ? formatInstant(stale.lastSuccess, zone) : 'never';
      lines.push(`_Refreshing ${escapeSlack(stale.scope)} failed; showing values last fetched ${when}._`);
    }
    return lines.join('\n');
  }

  // Replies at once and reports the outcome later, so other messages are
  // answered while a long sync runs.
  private refresh(notify: (message: string) => Promise<void>): string {
    const { syncer } = this.deps;
    const alreadyRunning = syncer.running;
    void syncer
      .sync()
      .then((summary) => notify(describeSyncSummary(summary)))
      .catch((error: unknown) => notify(userFacingError(error)));
    return alreadyRunning ? 'A sync is already running; I will report when it finishes.' : 'Refresh started; I will report when it finishes.';
  }
}

function describeSyncSummary(summary: SyncSummary): string {
  if (summary.authFailed) return TOKEN_INVALID_MESSAGE;
  if (summary.ok && summary.partialScopes.length) {
    return `Refresh finished: ${summary.courses} active course(s) synced; ${summary.partialScopes.length} group(s) have partial coverage. Accessible module and content links were followed. Send \`status\` for details.`;
  }
  if (summary.ok) return `Refresh finished: ${summary.courses} active course(s) synced.`;
  if (summary.failedScopes.includes('courses')) return 'Refresh failed: the course list could not be fetched. Send `status` for details.';
  return `Refresh finished with ${summary.failedScopes.length} failed group(s); earlier data for those is kept. Send \`status\` for details.`;
}

function userFacingError(error: unknown): string {
  if (error instanceof CanvasError && error.kind === 'auth') return TOKEN_INVALID_MESSAGE;
  if (error instanceof CanvasError && error.kind === 'rate') return 'Canvas is rate limiting requests. Try again in a minute.';
  if (error instanceof ModelProviderError) {
    if (error.kind === 'auth') return error.message;
    if (error.kind === 'rate') return 'The model provider is busy. Try again in a minute.';
  }
  return 'I could not complete that request. Send `status` to check sync health and try again.';
}
