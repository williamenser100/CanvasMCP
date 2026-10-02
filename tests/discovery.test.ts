import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CourseDiscovery, MAX_DISCOVERED_RESOURCES } from '../src/ingestion/discovery.js';
import { ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

test('HTML discovery normalizes Canvas identifiers without forwarding URLs or query tokens', () => {
  const discovery = new CourseDiscovery(ORIGIN, PROGRAMMING);
  discovery.html(`
    <a href="next%20page?module_item_id=1">Next</a>
    <img src="/courses/${PROGRAMMING}/files/9001/preview?verifier=SECRET">
    <a data-api-endpoint="${ORIGIN}/api/v1/files/9002" href="/files/9002/download">Notes</a>
    <a href="//evil.example/files/9003">External</a>
    <a href="http://canvas.example.edu/files/9004">HTTP</a>
    <a href="/courses/999/files/9005">Other course</a>
    <a href="/courses/${PROGRAMMING}/pages/a%2fb">Invalid slug</a>
    <a href="/courses/${PROGRAMMING}/pages/%2e%2e">Traversal</a>
    <a href="/api/v1/conversations">Unapproved</a>
    <a href="javascript:alert(1)">Script</a>`, `/courses/${PROGRAMMING}/pages/start`);
  assert.deepEqual([...discovery.pages.keys()], ['next page']);
  assert.deepEqual([...discovery.files.keys()], [9001, 9002]);
});

test('link discovery bounds unique resources and preserves lock flags across duplicate references', () => {
  const discovery = new CourseDiscovery(ORIGIN, PROGRAMMING);
  discovery.page('same', 'Readable');
  discovery.page('same', 'Locked reference', true);
  assert.equal(discovery.pages.get('same')!.locked, true);
  for (let i = 1; i <= MAX_DISCOVERED_RESOURCES + 10; i++) discovery.file(i);
  assert.equal(discovery.files.size, MAX_DISCOVERED_RESOURCES);
  assert.equal(discovery.limited, true);
  discovery.file(NaN);
  discovery.file(-1);
  discovery.file(Number.MAX_SAFE_INTEGER + 1);
  assert.equal(discovery.files.size, MAX_DISCOVERED_RESOURCES);
});
