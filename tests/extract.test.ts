import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkText, extractText, htmlToText, UnsupportedFileError } from '../src/ingestion/extract.js';
import { tinyPdf } from './fixtures/canvas.js';

test('PDF extraction keeps page numbers and skips pages without text', async () => {
  const pages = await extractText(tinyPdf(['Alpha beta', '', 'Gamma delta']), 'application/pdf', 'doc.pdf');
  assert.deepEqual(
    pages.map((p) => [p.page, p.text]),
    [
      [1, 'Alpha beta'],
      [3, 'Gamma delta'],
    ],
  );
});

test('PDF without selectable text yields no pages', async () => {
  const pages = await extractText(tinyPdf(['']), 'application/pdf', 'scan.pdf');
  assert.equal(pages.length, 0);
});

test('PDF extraction accepts downloaded Node Buffer data', async () => {
  const data = Buffer.from(tinyPdf(['Downloaded course material']));
  const pages = await extractText(data, 'application/pdf', 'download.pdf');
  assert.deepEqual(pages, [{ page: 1, text: 'Downloaded course material' }]);
  assert.ok(data.length > 0, 'pdf.js must not detach the caller buffer');
});

test('text and HTML files are extracted as flat documents', async () => {
  const text = await extractText(new TextEncoder().encode('  hello\n\nworld '), 'text/plain', 'a.txt');
  assert.deepEqual(text, [{ text: 'hello world' }]);
  const html = await extractText(new TextEncoder().encode('<p>Hi <b>there</b></p><script>x()</script>'), 'text/html', 'a.html');
  assert.equal(html[0]?.text, 'Hi there');
  assert.equal(htmlToText('<ul><li>one</li><li>two</li></ul>'), 'one two');
});

test('unsupported files raise a typed error instead of being dropped silently', async () => {
  await assert.rejects(extractText(new Uint8Array([1, 2, 3]), 'video/mp4', 'lecture.mp4'), UnsupportedFileError);
});

test('chunking cuts at whitespace and loses no text', () => {
  const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
  const chunks = chunkText(words, 200);
  assert.ok(chunks.every((c) => c.length <= 200));
  assert.ok(chunks.every((c) => /^word\d+( word\d+)*$/.test(c)), 'no chunk splits a word');
  assert.equal(chunks.join(' '), words);
});
