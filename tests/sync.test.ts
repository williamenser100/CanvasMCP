import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING, tinyPdf, type FakeTransportOptions } from './fixtures/canvas.js';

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

test('unchanged files are not downloaded again; pages and access flags are rechecked', async () => {
  const { data, transport, store, syncer, downloader } = setup();
  await syncer.sync();
  const downloads = downloader.downloaded.length;
  const pages = pageFetches(transport.requests);

  await syncer.sync();
  assert.equal(downloader.downloaded.length, downloads, 'no file re-downloaded');
  assert.equal(pageFetches(transport.requests), pages * 2, 'pages are rechecked to discover links and changed access');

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

const denyListings = (url: URL) => {
  if (url.pathname === `/api/v1/courses/${PROGRAMMING}/pages`) return new Response('', { status: 404 });
  if (url.pathname === `/api/v1/courses/${PROGRAMMING}/files`) return new Response('', { status: 403 });
  return undefined;
};

test('denied listings still index module pages, nested page links, and linked files', async () => {
  const { data, store, syncer, transport, downloader } = setup({ intercept: denyListings });
  data.pages[PROGRAMMING]![0]!.body += `
    <a href="/courses/${PROGRAMMING}/pages/nested">Nested page</a>
    <a href="https://foreign.example/files/9999">Foreign file</a>
    <a href="/courses/999/files/9998">Other course</a>
    <a href="/api/v1/users/self/profile">Unrelated route</a>`;
  data.pages[PROGRAMMING]!.push({
    page_id: 3, url: 'nested', title: 'Nested reading',
    body: `<p>Nested material describes polymorphism.</p>
      <a href="project-requirements">Cycle back</a>
      <a href="/files/9002/download?verifier=UNTRUSTED">Sorting notes</a>
      <a href="/courses/${PROGRAMMING}/files/9004">Locked file</a>`,
  });
  // Real Canvas uses a hyphen in this metadata field, and filenames may lack
  // an extension. The provider's MIME type must still reach extraction.
  data.files[PROGRAMMING]![1]!.filename = 'notes';
  data.files[PROGRAMMING]![1]!['content-type'] = 'text/plain';
  delete data.files[PROGRAMMING]![1]!.content_type;

  const result = await syncer.sync();
  assert.equal(result.ok, true);
  assert.equal(store.search('observer pattern')[0]?.type, 'page');
  assert.equal(store.search('polymorphism')[0]?.title, 'Nested reading');
  assert.equal(store.search('quicksort pivot')[0]?.type, 'file');
  assert.equal(store.search('recursion')[0]?.page, 2);
  assert.deepEqual(downloader.downloaded.sort(), [9001, 9002]);
  for (const group of ['page', 'file']) {
    const state = store.syncStates().find(s => s.scope === `${PROGRAMMING}:${group}`)!;
    assert.equal(state.last_error, null);
    assert.match(state.coverage, /listing unavailable.*partial coverage/);
  }
  const requests = transport.requests.map(r => new URL(r.url));
  assert.equal(requests.filter(u => u.pathname.endsWith('/pages/nested')).length, 1);
  assert.equal(requests.filter(u => u.pathname.endsWith('/pages/project-requirements')).length, 1);
  assert.ok(requests.some(u => u.pathname.endsWith('/files/9002')));
  assert.ok(requests.every(u => u.origin === ORIGIN && !u.href.includes('UNTRUSTED')));
  assert.ok(requests.every(u => !/9998|9999|users\/self/.test(u.pathname)));
  store.close();
});

test('syllabus, assignments, and announcements seed discovery even with no modules', async () => {
  const { data, store, syncer } = setup({ intercept: denyListings });
  data.modules[PROGRAMMING] = [];
  data.courses[0]!.syllabus_body = `<a href="/courses/${PROGRAMMING}/pages/project-requirements">Project</a>`;
  data.assignments[PROGRAMMING]![0]!.description = `<a href="/courses/${PROGRAMMING}/files/9001">Slides</a>`;
  data.announcements[PROGRAMMING]![0]!.message = `<a href="/api/v1/files/9002">Notes</a>`;
  await syncer.sync();
  assert.equal(store.search('observer pattern')[0]?.type, 'page');
  assert.equal(store.search('recursion')[0]?.type, 'file');
  assert.equal(store.search('quicksort pivot')[0]?.type, 'file');
  store.close();
});

test('partial discovery rechecks known files, replaces obsolete PDF pages, and excludes revoked content', async () => {
  let restricted = false;
  let revoked = false;
  const { data, store, syncer } = setup({ intercept: url => {
    if (revoked && url.pathname.endsWith('/files/9002')) return new Response('', { status: 403 });
    return restricted ? denyListings(url) : undefined;
  } });
  await syncer.sync();
  assert.equal(store.search('quicksort pivot').length, 1);

  restricted = true;
  data.files[PROGRAMMING]![0]!.updated_at = '2026-09-29T00:00:00Z';
  data.fileBytes[9001] = tinyPdf(['Updated slides discuss inheritance']);
  await syncer.sync();
  assert.equal(store.search('quicksort pivot').length, 1, 'known files outside the module graph are rechecked');
  assert.equal(store.search('recursion').length, 0, 'the obsolete second PDF page is removed despite partial discovery');
  assert.equal(store.search('inheritance')[0]?.page, 1);

  revoked = true;
  await syncer.sync();
  assert.equal(store.search('quicksort pivot').length, 0);
  assert.equal(store.existing(PROGRAMMING, 'file', '9002')[0]?.status, 'inaccessible');
  assert.match(store.syncStates().find(s => s.scope === `${PROGRAMMING}:file`)!.coverage, /inaccessible 1/);
  store.close();
});

test('a newly locked module invalidates cached linked content without downloading it', async () => {
  const { data, store, syncer, downloader } = setup({ intercept: denyListings });
  await syncer.sync();
  assert.equal(store.search('recursion').length, 1);
  const before = downloader.downloaded.length;
  data.modules[PROGRAMMING]![0]!.state = 'locked';
  await syncer.sync();
  assert.equal(downloader.downloaded.length, before);
  assert.equal(store.search('recursion').length, 0);
  assert.equal(store.search('observer pattern').length, 0);
  assert.equal(store.existing(PROGRAMMING, 'file', '9001')[0]?.status, 'locked');
  store.close();
});

test('token rejection during individual file retrieval aborts discovery immediately', async () => {
  const { store, syncer, transport } = setup({ intercept: url => {
    if (url.pathname.endsWith('/files/9001')) return new Response('', { status: 401 });
    return denyListings(url);
  } });
  const result = await syncer.sync();
  assert.equal(result.authFailed, true);
  assert.deepEqual(result.failedScopes, [`${PROGRAMMING}:file`]);
  assert.ok(transport.requests.at(-1)!.url.endsWith('/files/9001'));
  store.close();
});
