import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING, type FakeTransportOptions } from './fixtures/canvas.js';

function setup(options: FakeTransportOptions = {}) {
  const data = fixtureData();
  const transport = fakeTransport(data, options);
  const store = new Store(':memory:');
  const canvas = new CanvasClient(ORIGIN, 'token', { transport: transport.fetch });
  const downloader = new FakeDownloader(data);
  const syncer = new Syncer(canvas, downloader, store);
  return { data, transport, store, syncer, downloader };
}

const pageFetches = (requests: { url: string }[]) => requests.filter((r) => /\/pages\/[^/?]+/.test(r.url)).length;

test('a full sync indexes every supported resource and records coverage gaps', async () => {
  const { store, syncer, downloader } = setup();
  const summary = await syncer.sync();
  assert.equal(summary.ok, true);
  assert.equal(summary.courses, 2);

  assert.deepEqual(
    store.courses().map((c) => c.title),
    ['DD1337 HT26 Programmering', 'SF1624 Algebra och geometri'],
  );
  assert.equal(store.assignments(PROGRAMMING).length, 3);
  assert.equal(store.announcements(PROGRAMMING)[0]?.title, 'Lab 1 clarification');

  const recursion = store.search('recursion');
  assert.equal(recursion[0]?.title, 'intro.pdf');
  assert.equal(recursion[0]?.page, 2);
  assert.equal(store.search('quicksort pivot')[0]?.title, 'notes.txt');
  assert.equal(store.search('observer pattern')[0]?.url, `${ORIGIN}/courses/${PROGRAMMING}/pages/project-requirements`);
  assert.equal(store.search('weekly labs mandatory')[0]?.type, 'course', 'syllabus text is indexed');
  assert.equal(store.search('Week 1 Intro slides')[0]?.type, 'module');
  assert.equal(store.calendarEvents(PROGRAMMING, '2026-09-01T00:00:00Z', '2026-12-01T00:00:00Z').length, 1);

  assert.deepEqual(store.gaps(PROGRAMMING), { locked: 2, unsupported: 1 });
  const files = store.syncStates().find((s) => s.scope === `${PROGRAMMING}:file`)!;
  assert.equal(files.coverage, '4 listed; gaps: unsupported 1, locked 1');
  assert.ok(store.syncStates().every((s) => s.last_error === null));
  assert.deepEqual(downloader.downloaded.sort(), [9001, 9002, 9003]);
  store.close();
});

test('unchanged files and pages are not fetched again, changed ones are', async () => {
  const { data, transport, store, syncer, downloader } = setup();
  await syncer.sync();
  const downloads = downloader.downloaded.length;
  const pages = pageFetches(transport.requests);

  await syncer.sync();
  assert.equal(downloader.downloaded.length, downloads, 'no file re-downloaded');
  assert.equal(pageFetches(transport.requests), pages, 'no page body re-fetched');

  data.files[PROGRAMMING]![1]!.updated_at = '2026-09-25T00:00:00Z';
  data.fileBytes[9002] = new TextEncoder().encode('Mergesort splits the array in halves.');
  await syncer.sync();
  assert.equal(downloader.downloaded.length, downloads + 1);
  assert.equal(store.search('mergesort halves').length, 1);
  assert.equal(store.search('quicksort pivot').length, 0);
  store.close();
});

test('resources missing from a complete listing are excluded from answers', async () => {
  const { data, store, syncer } = setup();
  await syncer.sync();
  data.files[PROGRAMMING] = data.files[PROGRAMMING]!.filter((f) => f.id !== 9002);
  data.assignments[PROGRAMMING] = data.assignments[PROGRAMMING]!.filter((a) => a.id !== 1003);
  await syncer.sync();
  assert.equal(store.search('quicksort pivot').length, 0);
  assert.deepEqual(
    store.assignments(PROGRAMMING).map((a) => a.title),
    ['Lab 1', 'Project'],
  );
  store.close();
});

test('a failing resource group keeps earlier data and is reported as stale', async () => {
  let failFiles = false;
  const { store, syncer } = setup({
    intercept: (url) => (failFiles && url.pathname === `/api/v1/courses/${PROGRAMMING}/files` ? new Response('boom', { status: 500 }) : undefined),
  });
  await syncer.sync();
  const before = store.syncStates().find((s) => s.scope === `${PROGRAMMING}:file`)!;

  failFiles = true;
  const summary = await syncer.sync();
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.failedScopes, [`${PROGRAMMING}:file`]);
  assert.equal(store.search('quicksort pivot').length, 1, 'file text retained');
  const after = store.syncStates().find((s) => s.scope === `${PROGRAMMING}:file`)!;
  assert.equal(after.last_success, before.last_success);
  assert.ok(after.last_error);
  assert.match(after.error_message ?? '', /HTTP 500/);
  store.close();
});

test('a failed course listing changes nothing and reports the failure', async () => {
  let failCourses = false;
  const { store, syncer } = setup({
    intercept: (url) => (failCourses && url.pathname === '/api/v1/courses' ? new Response('', { status: 503 }) : undefined),
  });
  await syncer.sync();
  failCourses = true;
  const summary = await syncer.sync();
  assert.equal(summary.ok, false);
  assert.equal(store.courses().length, 2);
  assert.equal(store.search('recursion').length, 1);
  assert.ok(store.syncStates().find((s) => s.scope === 'courses')!.last_error);
  store.close();
});

test('a rejected token aborts the sync and keeps earlier data', async () => {
  let reject = false;
  const { store, syncer, transport } = setup({
    intercept: (url) => (reject && url.pathname.endsWith('/discussion_topics') ? new Response('', { status: 401 }) : undefined),
  });
  await syncer.sync();
  reject = true;
  const summary = await syncer.sync();
  assert.equal(summary.authFailed, true);
  assert.deepEqual(summary.failedScopes, [`${PROGRAMMING}:announcement`], 'the run stopped at the first rejected request');
  const requestsAfter = transport.requests.length;
  await syncer.sync();
  assert.equal(transport.requests.length, requestsAfter, 'no further Canvas requests once the token is rejected');
  const state = store.syncStates().find((s) => s.scope === `${PROGRAMMING}:announcement`)!;
  assert.match(state.error_message ?? '', /access token/);
  assert.equal(store.search('observer pattern').length, 1, 'previously fetched content kept');
  assert.equal(store.announcements(PROGRAMMING).length, 2, 'previously fetched announcements kept');
  store.close();
});

test('concurrent sync calls share one run', async () => {
  const { syncer, transport } = setup();
  const [a, b] = await Promise.all([syncer.sync(), syncer.sync()]);
  assert.equal(a, b);
  const courseListings = transport.requests.filter((r) => new URL(r.url).pathname === '/api/v1/courses').length;
  assert.equal(courseListings, 1);
});
