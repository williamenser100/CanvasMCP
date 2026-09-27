import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DateTime } from 'luxon';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { assignmentsDue, deadlineReport, formatInstant, weekWindow } from '../src/retrieval/deadlines.js';
import { courseCodesIn, matchCourses } from '../src/retrieval/courses.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

const ZONE = 'Europe/Stockholm';

test('the week window is Monday to Monday in Stockholm and survives DST changes', () => {
  const spring = weekWindow(DateTime.fromISO('2026-03-29T12:00:00', { zone: ZONE }));
  assert.equal(spring.start.toISO(), '2026-03-23T00:00:00.000+01:00');
  assert.equal(spring.end.toISO(), '2026-03-30T00:00:00.000+02:00');
  assert.equal(spring.end.diff(spring.start, 'hours').hours, 167);

  const autumn = weekWindow(DateTime.fromISO('2026-10-25T12:00:00', { zone: ZONE }));
  assert.equal(autumn.end.diff(autumn.start, 'hours').hours, 169);

  const sunday = weekWindow(DateTime.fromISO('2026-10-04T23:30:00', { zone: ZONE }));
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

  const { start, end } = weekWindow(DateTime.fromISO('2026-09-30T10:00:00', { zone: ZONE }));
  assert.deepEqual(
    assignmentsDue(store, 1, start, end).map((a) => a.title),
    ['sunday-late'],
  );
  assert.deepEqual(
    store.assignments(1).filter((a) => !a.due_at).map((a) => a.title),
    ['undated'],
  );
  assert.equal(formatInstant('2026-10-04T21:59:00Z', ZONE), 'Sun 4 Oct 2026 23:59');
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

  const { start, end } = weekWindow(DateTime.fromISO('2026-09-30T10:00:00', { zone: ZONE }));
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

test('course references are matched by code or full title', () => {
  const store = new Store(':memory:');
  store.upsert({ course_id: 1, type: 'course', remote_id: '1', title: 'DD1337 HT26 Programmering', url: 'https://c/1', text: '', status: 'ok' });
  store.upsert({ course_id: 2, type: 'course', remote_id: '2', title: 'SF1624 Algebra och geometri', url: 'https://c/2', text: '', status: 'ok' });
  assert.deepEqual(courseCodesIn('what is due in dd1337 and SF1624?'), ['DD1337', 'SF1624']);
  assert.deepEqual(
    matchCourses(store.courses(), 'next lab in dd1337').map((c) => c.course_id),
    [1],
  );
  assert.deepEqual(
    matchCourses(store.courses(), 'the algebra och geometri exam').map((c) => c.course_id),
    [2],
  );
  assert.equal(matchCourses(store.courses(), 'anything due?').length, 0);
  store.close();
});
