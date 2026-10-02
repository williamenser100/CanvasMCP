import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DateTime } from 'luxon';
import { executeTool, SourceRegistry } from '../src/assistant/tools.js';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { matchesLecture } from '../src/retrieval/lectures.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

function setup() {
  const data = fixtureData();
  data.moduleItems[7001]![1]!.title = 'Föreläsning 10 (260923): Regulatorstrukturer, IMC';
  data.pages[PROGRAMMING]![0]!.body += `<a href="/courses/${PROGRAMMING}/files/9001">Lecture PDF</a>`;
  const transport = fakeTransport(data, { intercept: url => /\/courses\/101\/(pages|files)$/.test(url.pathname) ? new Response('', { status: 403 }) : undefined });
  const store = new Store(':memory:');
  store.upsert({ course_id: PROGRAMMING, type: 'course', remote_id: String(PROGRAMMING), title: 'DD1337 Programming', url: `${ORIGIN}/courses/${PROGRAMMING}`, text: '', status: 'ok' });
  const downloader = new FakeDownloader(data);
  const syncer = new Syncer(new CanvasClient(ORIGIN, 't', { transport: transport.fetch }), downloader, store);
  const sources = new SourceRegistry();
  const ctx = { store, syncer, sources, zone: 'Europe/Stockholm', now: DateTime.now() };
  return { data, store, syncer, transport, downloader, sources, ctx };
}

test('lecture number matching handles Swedish titles and filenames without matching dates or other numbers', () => {
  for (const title of ['Föreläsning 10 (260923): IMC', 'Lecture 10: Controller structures', 'EL1000_F10_AF.pdf', 'F10_2023.pdf', 'L10.pdf']) {
    assert.equal(matchesLecture(title, 10), true, title);
  }
  for (const title of ['Föreläsning 6 (260910): Robustness', 'Lecture 100', 'EL1000_F100_AF.pdf', 'Övning 10', 'Announcement: rescheduled to October 10']) {
    assert.equal(matchesLecture(title, 10), false, title);
  }
});

test('lecture lookup reads linked PDF pages on demand with a cold cache and denied listings', async () => {
  const { store, transport, downloader, sources, ctx } = setup();
  assert.equal(store.search('recursion').length, 0);
  const result = await executeTool('get_lecture_material', { course_id: PROGRAMMING, lecture_number: 10 }, ctx);
  assert.match(result.content, /Welcome to programming/);
  assert.match(result.content, /page 2.*\nRecursion means a function calls itself/);
  assert.equal(sources.get('S2')!.page, 2);
  assert.equal(sources.get('S2')!.url, `${ORIGIN}/courses/${PROGRAMMING}/files/9001`);
  assert.deepEqual(downloader.downloaded, [9001]);
  assert.ok(transport.requests.every(r => r.method === 'GET' && !/\/courses\/101\/(pages|files)\?/.test(r.url)));
  assert.equal(store.search('recursion')[0]?.page, 2, 'the on-demand read also warms the shared cache');
  store.close();
});

test('lecture lookup rechecks current access and distinguishes locked PDFs from readable metadata', async () => {
  const { data, store, downloader, ctx } = setup();
  await executeTool('get_lecture_material', { course_id: PROGRAMMING, lecture_number: 10 }, ctx);
  data.files[PROGRAMMING]![0]!.locked_for_user = true;
  const result = await executeTool('get_lecture_material', { course_id: PROGRAMMING, lecture_number: 10 }, ctx);
  assert.match(result.content, /No readable linked document text/);
  assert.match(result.content, /intro.pdf: locked/);
  assert.doesNotMatch(result.content, /Recursion means/);
  assert.equal(store.search('recursion').length, 0);
  assert.deepEqual(downloader.downloaded, [9001]);
  store.close();
});

test('lecture lookup validates course and lecture arguments and reports a missing lecture honestly', async () => {
  const { store, ctx } = setup();
  const invalid = await executeTool('get_lecture_material', { course_id: PROGRAMMING, lecture_number: 'https://evil.example' }, ctx);
  assert.equal(invalid.isError, true);
  const unknownCourse = await executeTool('get_lecture_material', { course_id: 999, lecture_number: 10 }, ctx);
  assert.equal(unknownCourse.isError, true);
  const missing = await executeTool('get_lecture_material', { course_id: PROGRAMMING, lecture_number: 11 }, ctx);
  assert.match(missing.content, /No module page or file matches lecture 11/);
  assert.doesNotMatch(missing.content, /Recursion means/);
  store.close();
});
