import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DateTime } from 'luxon';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { CanvasMcpService } from '../src/mcp/service.js';
import { assignmentsDue, deadlineReport } from '../src/retrieval/deadlines.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

const ZONE = 'Europe/Stockholm';

function range(from: string, to: string) {
  const data = fixtureData();
  const store = new Store(':memory:');
  try {
    const canvas = new CanvasClient(ORIGIN, 't', { transport: fakeTransport(data).fetch });
    const syncer = new Syncer(canvas, new FakeDownloader(data), store);
    return new CanvasMcpService(canvas, syncer, store, ZONE).range(from, to);
  } finally { store.close(); }
}

test('MCP inclusive date ranges respect Stockholm daylight saving changes', () => {
  const spring = range('2026-03-23', '2026-03-29');
  assert.equal(spring.start.toISO(), '2026-03-23T00:00:00.000+01:00');
  assert.equal(spring.end.toISO(), '2026-03-30T00:00:00.000+02:00');
  assert.equal(spring.end.diff(spring.start, 'hours').hours, 167);

  const autumn = range('2026-10-19', '2026-10-25');
  assert.equal(autumn.end.diff(autumn.start, 'hours').hours, 169);

  const sunday = range('2026-09-28', '2026-10-04');
  assert.equal(sunday.start.toISODate(), '2026-09-28');
});

test('due dates are compared against Stockholm midnight, and undated assignments are listed separately', () => {
  const store = new Store(':memory:');
  store.upsert({ course_id: 1, type: 'course', remote_id: '1', title: 'C', url: 'https://c/1', text: '', status: 'ok' });
  const add = (id: string, due: string | null) =>
    store.upsert({ course_id: 1, type: 'assignment', remote_id: id, title: id, url: `https://c/${id}`, text: '', status: 'ok', due_at: due });
  add('sunday-late', '2026-10-04T21:59:00Z'); // Sunday 23:59 Stockholm
  add('monday-start', '2026-10-04T22:00:00Z'); // Monday 00:00 Stockholm, next week
  add('undated', null);

  const { start, end } = range('2026-09-28', '2026-10-04');
  assert.deepEqual(
    assignmentsDue(store, 1, start, end).map((a) => a.title),
    ['sunday-late'],
  );
  assert.deepEqual(
    store.assignments(1).filter((a) => !a.due_at).map((a) => a.title),
    ['undated'],
  );
  assert.equal(DateTime.fromISO('2026-10-04T21:59:00Z').setZone(ZONE).toISO(), '2026-10-04T23:59:00.000+02:00');
  store.close();
});

test('deadline reports refresh first and label courses whose refresh failed', async () => {
  const data = fixtureData();
  let fail = false;
  const transport = fakeTransport(data, {
    intercept: (url) => (fail && url.pathname.endsWith('/assignments') ? new Response('', { status: 500 }) : undefined),
  });
  const store = new Store(':memory:');
  const syncer = new Syncer(new CanvasClient(ORIGIN, 't', { transport: transport.fetch }), new FakeDownloader(data), store);
  await syncer.sync();

  const { start, end } = range('2026-09-28', '2026-10-04');
  const fresh = await deadlineReport(store, syncer, undefined, start, end);
  assert.deepEqual(
    fresh.dated.map((a) => a.title),
    ['Lab 1', 'Homework 1'],
  );
  assert.deepEqual(
    fresh.undated.map((a) => a.title),
    ['Project'],
  );
  assert.equal(fresh.stale.length, 0);

  fail = true;
  const stale = await deadlineReport(store, syncer, PROGRAMMING, start, end);
  assert.deepEqual(
    stale.dated.map((a) => a.title),
    ['Lab 1'],
  );
  assert.equal(stale.stale.length, 1);
  assert.ok(stale.stale[0]!.lastSuccess);
  store.close();
});
