import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resourceKey, Store, type Resource } from '../src/storage/db.js';

const course = (id: number, title: string): Resource => ({
  course_id: id,
  type: 'course',
  remote_id: String(id),
  title,
  url: `https://canvas.example.edu/courses/${id}`,
  text: '',
  status: 'ok',
});

const page = (courseId: number, slug: string, text: string): Resource => ({
  course_id: courseId,
  type: 'page',
  remote_id: slug,
  title: slug,
  url: `https://canvas.example.edu/courses/${courseId}/pages/${slug}`,
  text,
  status: 'ok',
});

test('search is scoped to active courses and reflects reconciliation', () => {
  const store = new Store(':memory:');
  store.upsert(course(1, 'Robotics'));
  store.upsert(course(2, 'Algebra'));
  store.upsert(page(1, 'intro', 'a unique phrase about robotics'));
  store.upsert(page(2, 'intro', 'another phrase about robotics and matrices'));

  assert.equal(store.search('robotics').length, 2);
  assert.equal(store.search('robotics', 2).length, 1);
  assert.equal(store.search('matrices')[0]?.course_id, 2);

  // Page removed from course 1 after a complete listing.
  store.reconcile(1, 'page', new Set());
  assert.equal(store.search('robotics').length, 1);
  assert.equal(store.get(resourceKey(page(1, 'intro', ''))), undefined);

  // Course 2 disappears: its content must no longer be searchable.
  store.reconcile(undefined, 'course', new Set([resourceKey(course(1, ''))]));
  assert.equal(store.search('robotics').length, 0);

  // Re-appearing content is indexed again.
  store.upsert(page(1, 'intro', 'a unique phrase about robotics'));
  assert.equal(store.search('robotics').length, 1);
  store.close();
});

test('non-ok resources are kept as coverage gaps but never indexed', () => {
  const store = new Store(':memory:');
  store.upsert(course(1, 'Robotics'));
  store.upsert({ ...page(1, 'locked', 'hidden robotics text'), status: 'locked' });
  assert.equal(store.search('robotics').length, 0);
  assert.deepEqual(store.gaps(1), { locked: 1 });
  store.upsert(page(1, 'locked', 'hidden robotics text'));
  assert.equal(store.search('robotics').length, 1);
  assert.deepEqual(store.gaps(1), {});
  store.close();
});

test('a failed sync keeps the previous success time and coverage', () => {
  const store = new Store(':memory:');
  store.recordSync('1:file', { ok: true, coverage: '3 listed' });
  const before = store.syncStates()[0]!;
  store.recordSync('1:file', { ok: false, message: 'HTTP 500' });
  const after = store.syncStates()[0]!;
  assert.equal(after.last_success, before.last_success);
  assert.equal(after.coverage, '3 listed');
  assert.equal(after.error_message, 'HTTP 500');
  store.recordSync('1:file', { ok: true, coverage: '4 listed' });
  assert.equal(store.syncStates()[0]!.last_error, null);
  store.close();
});

test('search tolerates punctuation and quotes in the question', () => {
  const store = new Store(':memory:');
  store.upsert(course(1, 'Robotics'));
  store.upsert(page(1, 'intro', 'The "observer" pattern: subject and observers.'));
  assert.equal(store.search('what is the "observer" pattern?').length, 1);
  assert.equal(store.search('?!').length, 0);
  store.close();
});

test('partial reconciliation removes obsolete chunks only for refreshed objects', () => {
  const store = new Store(':memory:');
  store.upsert(course(1, 'Robotics'));
  const file = { ...page(1, 'slides', 'Current robotics slides'), type: 'file' as const, page: 1 };
  const oldPage = { ...file, page: 2, text: 'Obsolete kinematics material' };
  const unvisited = { ...file, remote_id: 'unvisited', text: 'Retained dynamics material' };
  for (const row of [file, oldPage, unvisited]) store.upsert(row);
  store.reconcile(1, 'file', new Set([resourceKey(file)]), new Set(['slides']));
  assert.equal(store.search('kinematics').length, 0);
  assert.equal(store.search('dynamics').length, 1);
  assert.equal(store.search('robotics').length, 1);
  store.close();
});

test('a failed transaction rolls back, and a failed nested one rolls back only its own writes', () => {
  const store = new Store(':memory:');
  store.upsert(course(1, 'Robotics'));
  assert.throws(() => store.transaction(() => {
    store.upsert(page(1, 'lost', 'vanishing robotics notes'));
    throw new Error('boom');
  }), /boom/);
  assert.equal(store.search('vanishing', 1).length, 0);

  store.transaction(() => {
    store.upsert(page(1, 'kept', 'durable robotics notes'));
    assert.throws(() => store.transaction(() => {
      store.upsert(page(1, 'inner', 'ephemeral robotics notes'));
      throw new Error('inner');
    }));
  });
  assert.equal(store.search('durable', 1).length, 1);
  assert.equal(store.search('ephemeral', 1).length, 0);
  store.close();
});
