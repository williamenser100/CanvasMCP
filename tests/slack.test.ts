import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { authorized, CommandHandler, escapeSlack, EventDeduplicator, splitMessage } from '../src/slack/app.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN } from './fixtures/canvas.js';

test('only the allowed user in the allowed workspace, in a DM, is authorized', () => {
  const ok = { team: 'T1', user: 'U1', channel_type: 'im' };
  assert.equal(authorized(ok, 'T1', 'U1'), true);
  assert.equal(authorized({ ...ok, user: 'U2' }, 'T1', 'U1'), false);
  assert.equal(authorized({ ...ok, team: 'T2' }, 'T1', 'U1'), false);
  assert.equal(authorized({ ...ok, channel_type: 'channel' }, 'T1', 'U1'), false);
  assert.equal(authorized({ ...ok, channel_type: 'mpim' }, 'T1', 'U1'), false);
  assert.equal(authorized({ ...ok, bot_id: 'B1' }, 'T1', 'U1'), false);
  assert.equal(authorized({ ...ok, subtype: 'message_changed' }, 'T1', 'U1'), false);
  assert.equal(authorized({ ...ok, subtype: 'message_deleted' }, 'T1', 'U1'), false);
  assert.equal(authorized({ user: 'U1', channel_type: 'im' }, 'T1', 'U1'), false, 'missing team fails closed');
});

test('redelivered events are recognised as duplicates within the window', () => {
  const dedupe = new EventDeduplicator(1000);
  assert.equal(dedupe.isDuplicate('Ev1', 0), false);
  assert.equal(dedupe.isDuplicate('Ev1', 10), true);
  assert.equal(dedupe.isDuplicate('Ev2', 10), false);
  assert.equal(dedupe.isDuplicate('Ev1', 5000), false, 'expired entries are forgotten');
});

test('long replies are split at line breaks without losing text', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  const parts = splitMessage(lines);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 3500));
  assert.equal(parts.join('\n'), lines);
  assert.deepEqual(splitMessage('a'.repeat(8000)).join(''), 'a'.repeat(8000));
  assert.equal(escapeSlack('<b> & c'), '&lt;b&gt; &amp; c');
});

test('deterministic commands answer from the store without a model', async () => {
  const data = fixtureData();
  const store = new Store(':memory:');
  const syncer = new Syncer(new CanvasClient(ORIGIN, 't', { transport: fakeTransport(data).fetch }), new FakeDownloader(data), store);
  const commands = new CommandHandler({ store, syncer, zone: 'Europe/Stockholm' });
  const notes: string[] = [];
  const notify = async (m: string) => {
    notes.push(m);
  };

  assert.match((await commands.handle('help', notify))!, /Commands:/);
  assert.match((await commands.handle('courses', notify))!, /No courses are synced yet/);
  assert.equal(await commands.handle('status', notify), 'No sync has completed yet.');

  assert.match((await commands.handle('refresh', notify))!, /Refresh started/);
  assert.match((await commands.handle('refresh', notify))!, /already running/);
  await syncer.sync();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(notes, ['Refresh finished: 2 active course(s) synced.', 'Refresh finished: 2 active course(s) synced.']);

  const courses = (await commands.handle('Courses?', notify))!;
  assert.match(courses, /<https:\/\/canvas\.example\.edu\/courses\/101\|DD1337 HT26 Programmering>/);

  const status = (await commands.handle('status', notify))!;
  assert.match(status, /DD1337 HT26 Programmering \/ file: synced .*; 4 listed; gaps: unsupported 1, locked 1/);

  const deadlines = (await commands.handle('deadlines', notify))!;
  assert.match(deadlines, /Due this week/);
  assert.match(deadlines, /Without a due date/);
  assert.match(deadlines, /<https:\/\/canvas\.example\.edu\/courses\/101\/assignments\/1002\|Project>/);

  assert.equal(await commands.handle('what should I prepare for the lab?', notify), undefined);
  store.close();
});

test('refresh and status disclose recovered content with partial coverage', async () => {
  const data = fixtureData();
  const store = new Store(':memory:');
  const transport = fakeTransport(data, { intercept: url => /\/courses\/101\/(pages|files)$/.test(url.pathname) ? new Response('', { status: 403 }) : undefined });
  const syncer = new Syncer(new CanvasClient(ORIGIN, 't', { transport: transport.fetch }), new FakeDownloader(data), store);
  const commands = new CommandHandler({ store, syncer, zone: 'Europe/Stockholm' });
  const replies: string[] = [];
  const notify = async (message: string) => { replies.push(message); };
  await commands.handle('refresh', notify);
  await syncer.sync();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(replies[0]!, /2 group\(s\) have partial coverage/);
  assert.match((await commands.handle('status', notify))!, /listing unavailable.*partial coverage/);
  store.close();
});
