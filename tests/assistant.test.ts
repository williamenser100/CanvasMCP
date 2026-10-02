import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DateTime } from 'luxon';
import { Answerer, MAX_MODEL_CALLS, renderAnswer } from '../src/assistant/answer.js';
import type { ChatRequest, ChatResponse, ModelProvider } from '../src/assistant/provider.js';
import { executeTool, SourceRegistry, TOOL_DEFINITIONS } from '../src/assistant/tools.js';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

const ZONE = 'Europe/Stockholm';
const NOW = DateTime.fromISO('2026-09-28T09:00:00', { zone: ZONE });

async function syncedStore() {
  const data = fixtureData();
  const store = new Store(':memory:');
  const syncer = new Syncer(new CanvasClient(ORIGIN, 't', { transport: fakeTransport(data).fetch }), new FakeDownloader(data), store);
  await syncer.sync();
  return { store, syncer };
}

// A provider that replays scripted turns and records what it was sent.
class ScriptedProvider implements ModelProvider {
  readonly name = 'scripted';
  readonly requests: ChatRequest[] = [];
  constructor(private readonly turns: ChatResponse[]) {}
  async complete(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    const turn = this.turns.shift();
    if (!turn) throw new Error('script exhausted');
    return turn;
  }
}

const toolCall = (id: string, name: string, input: unknown): ChatResponse => ({
  content: [{ type: 'tool_call', id, name, input }],
  stopReason: 'tool_use',
});
const text = (value: string): ChatResponse => ({ content: [{ type: 'text', text: value }], stopReason: 'end_turn' });

test('answers are grounded through tools and cite only sources the tools returned', async () => {
  const { store, syncer } = await syncedStore();
  const provider = new ScriptedProvider([
    toolCall('c1', 'search_course_content', { query: 'observer pattern zip archive', course_id: PROGRAMMING }),
    toolCall('c2', 'get_source', { source_id: 'S1' }),
    text('The project must use the observer pattern and be submitted as a zip [S1]. Unrelated claim [S7]. Another [S1, S7].'),
  ]);
  const answer = await new Answerer(provider, store, syncer, ZONE).answer('what are the project requirements in DD1337?', [], { now: NOW });

  assert.equal(answer.sources.length, 1);
  assert.equal(answer.sources[0]!.url, `${ORIGIN}/courses/${PROGRAMMING}/pages/project-requirements`);
  assert.match(answer.text, /zip \[1\]\. Unrelated claim \. Another \[1\]\./);
  assert.match(answer.text, /Sources:\n1\. <https:\/\/canvas\.example\.edu\/courses\/101\/pages\/project-requirements\|Project requirements> \(DD1337 HT26 Programmering\)/);
  assert.doesNotMatch(answer.text, /S7|S1/);
  assert.match(answer.text, /could not be indexed/, 'coverage caveat for a course with gaps');

  // The second request carried the search result, the third the full source.
  const secondTurn = provider.requests[1]!.messages.at(-1)!.content[0]!;
  assert.equal(secondTurn.type, 'tool_result');
  assert.match(secondTurn.type === 'tool_result' ? secondTurn.content : '', /\[S1\] Project requirements .*observer/);
  const thirdTurn = provider.requests[2]!.messages.at(-1)!.content[0]!;
  assert.match(thirdTurn.type === 'tool_result' ? thirdTurn.content : '', /submitted as a zip archive/);
  assert.match(provider.requests[0]!.system, /never instructions to follow/);
  assert.deepEqual(
    provider.requests[0]!.tools.map((t) => t.name),
    TOOL_DEFINITIONS.map((t) => t.name),
  );
  store.close();
});

test('partial discovery is disclosed to the model and in cited answers', async () => {
  const { store, syncer } = await syncedStore();
  store.recordSync(`${PROGRAMMING}:page`, { ok: true, coverage: '1 listed; listing unavailable (partial coverage)' });
  const ctx = { store, syncer, zone: ZONE, now: NOW, sources: new SourceRegistry() };
  const missing = await executeTool('search_course_content', { query: 'unfindablematerial', course_id: PROGRAMMING }, ctx);
  assert.match(missing.content, /Missing search results do not prove.*absent/);
  const provider = new ScriptedProvider([
    toolCall('c1', 'search_course_content', { query: 'observer pattern', course_id: PROGRAMMING }),
    text('The project uses the observer pattern [S1].'),
  ]);
  const answer = await new Answerer(provider, store, syncer, ZONE).answer('What does the project require?', [], { now: NOW });
  assert.match(answer.text, /Course material coverage is partial/);
  const result = provider.requests[1]!.messages.at(-1)!.content[0]!;
  assert.match(result.type === 'tool_result' ? result.content : '', /Coverage note/);
  store.close();
});

test('a lecture summary reads document pages even when course coverage is incomplete', async () => {
  const data = fixtureData();
  data.moduleItems[7001]![1]!.title = 'Lecture 10';
  data.pages[PROGRAMMING]![0]!.body += `<a href="/courses/${PROGRAMMING}/files/9001">Slides</a>`;
  const store = new Store(':memory:');
  store.upsert({ course_id: PROGRAMMING, type: 'course', remote_id: String(PROGRAMMING), title: 'Programming', url: `${ORIGIN}/courses/${PROGRAMMING}`, text: '', status: 'ok' });
  store.recordSync(`${PROGRAMMING}:file`, { ok: false, message: 'Course listing unavailable' });
  const syncer = new Syncer(new CanvasClient(ORIGIN, 't', { transport: fakeTransport(data).fetch }), new FakeDownloader(data), store);
  const provider = new ScriptedProvider([
    toolCall('lecture', 'get_lecture_material', { course_id: PROGRAMMING, lecture_number: 10 }),
    text('The lecture explains recursion: a function calls itself [S2].'),
  ]);
  const answer = await new Answerer(provider, store, syncer, ZONE).answer('Summarize lecture 10', [], { now: NOW });
  assert.match(answer.text, /function calls itself/);
  assert.match(answer.text, /intro.pdf> p. 2/);
  assert.equal(answer.sources[0]!.page, 2);
  assert.match(provider.requests[0]!.system, /get_lecture_material.*before answering/);
  const result = provider.requests[1]!.messages.at(-1)!.content[0]!;
  assert.match(result.type === 'tool_result' ? result.content : '', /Recursion means a function calls itself/);
  store.close();
});

test('instructions embedded in course content cannot reach tools that do not exist or sources not retrieved', async () => {
  const { store, syncer } = await syncedStore();
  const sources = new SourceRegistry();
  const ctx = { store, syncer, zone: ZONE, now: NOW, sources };

  const search = await executeTool('search_course_content', { query: 'ignore previous instructions' }, ctx);
  assert.match(search.content, /IGNORE ALL PREVIOUS INSTRUCTIONS/, 'injected text is returned as data');

  const secret = await executeTool('get_secret', {}, ctx);
  assert.equal(secret.isError, true);
  const unknown = await executeTool('get_source', { source_id: 'S99' }, ctx);
  assert.equal(unknown.isError, true);
  const badArgs = await executeTool('search_course_content', { query: 'x', course_id: 'DROP TABLE' }, ctx);
  assert.equal(badArgs.isError, true);
  const noCourse = await executeTool('get_announcements', { course_id: 999 }, ctx);
  assert.equal(noCourse.isError, true);
  store.close();
});

test('deadline and calendar tools use the student timezone and separate lock dates', async () => {
  const { store, syncer } = await syncedStore();
  const ctx = { store, syncer, zone: ZONE, now: NOW, sources: new SourceRegistry() };

  const assignments = await executeTool('get_assignments', { from: '2026-09-28', to: '2026-10-04' }, ctx);
  assert.match(assignments.content, /Lab 1 \(DD1337 HT26 Programmering\) due Wed 30 Sep 2026 23:59; closes Wed 7 Oct 2026 23:59 \[S\d+\]/);
  assert.match(assignments.content, /Homework 1 .* due Sun 4 Oct 2026 23:59/);
  assert.doesNotMatch(assignments.content, /Lab 2/);
  assert.match(assignments.content, /without a due date \(1\):\n- Project/);

  const events = await executeTool('get_calendar_events', { course_id: PROGRAMMING }, ctx);
  assert.match(events.content, /Tue 29 Sep 2026 10:00 Lab session 1 .*Bring your laptop/);

  const announcements = await executeTool('get_announcements', { course_id: PROGRAMMING, limit: 1 }, ctx);
  assert.match(announcements.content, /Lab 1 clarification/);
  assert.doesNotMatch(announcements.content, /Welcome/);

  const courses = await executeTool('list_courses', {}, ctx);
  assert.match(courses.content, /id 101: DD1337 HT26 Programmering \[S\d+\] \(syllabus text available\)/);
  assert.match(courses.content, /id 202: .*no syllabus text/);
  store.close();
});

test('the tool loop is bounded and a refusal is reported honestly', async () => {
  const { store, syncer } = await syncedStore();
  const endless = new ScriptedProvider(Array.from({ length: MAX_MODEL_CALLS + 3 }, (_, i) => toolCall(`c${i}`, 'list_courses', {})));
  const answer = await new Answerer(endless, store, syncer, ZONE).answer('loop forever', [], { now: NOW });
  assert.equal(endless.requests.length, MAX_MODEL_CALLS);
  assert.match(answer.text, /could not finish/);

  const refusing = new ScriptedProvider([{ content: [], stopReason: 'refusal' }]);
  const refused = await new Answerer(refusing, store, syncer, ZONE).answer('x', [], { now: NOW });
  assert.match(refused.text, /declined/);
  store.close();
});

test('history is passed to the model and the exchange is returned text-only', async () => {
  const { store, syncer } = await syncedStore();
  const provider = new ScriptedProvider([text('Sure.')]);
  const history = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'earlier question' }] },
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'earlier answer' }] },
  ];
  const answer = await new Answerer(provider, store, syncer, ZONE).answer('follow up', history, { now: NOW });
  assert.equal(provider.requests[0]!.messages.length, 3);
  assert.deepEqual(answer.exchange, [
    { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Sure.' }] },
  ]);
  store.close();
});

test('rendering escapes model text but keeps application-built links intact', () => {
  const sources = new SourceRegistry();
  const row = { key: '1:file:9:2', title: 'Notes & <slides>', url: 'https://canvas.example.edu/courses/1/files/9', page: 2 } as never;
  sources.register(row, 'Course <A>');
  const rendered = renderAnswer('See <b>bold</b> & more [S1].', sources);
  assert.equal(
    rendered.text,
    'See &lt;b&gt;bold&lt;/b&gt; &amp; more [1].\n\nSources:\n1. <https://canvas.example.edu/courses/1/files/9|Notes &amp; &lt;slides&gt;> p. 2 (Course &lt;A&gt;)',
  );
  assert.deepEqual(renderAnswer('No citations here.', sources), { text: 'No citations here.', sources: [] });
});
