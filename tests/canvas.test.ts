import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CanvasClient, CanvasError, nextLink } from '../src/canvas/client.js';
import { isPublicAddress, pinnedLookup, SafeFileDownloader } from '../src/canvas/download.js';
import { DateTime } from 'luxon';
import { ALGEBRA, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

const client = (transport: typeof fetch) => new CanvasClient(ORIGIN, 'token-123', { transport });

test('requests are GET only, carry the bearer token, and refuse redirects', async () => {
  const fake = fakeTransport(fixtureData());
  await client(fake.fetch).profile();
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0]!.method, 'GET');
  assert.equal(fake.requests[0]!.headers.Authorization, 'Bearer token-123');
});

test('pagination follows next links until the listing is complete', async () => {
  const fake = fakeTransport(fixtureData(), { perPage: 2 });
  const assignments = await client(fake.fetch).assignments(PROGRAMMING);
  assert.deepEqual(
    assignments.map((a) => a.id),
    [1001, 1002, 1003],
  );
  assert.equal(fake.requests.length, 2);
});

test('a next link outside the Canvas origin is refused before any request', async () => {
  const seen: string[] = [];
  const transport = (async (input: string | URL | Request) => {
    seen.push(String(input));
    return new Response(JSON.stringify([{ id: 1, name: 'Course' }]), {
      headers: { link: '<https://evil.example/api/v1/courses?page=2>; rel="next"' },
    });
  }) as typeof fetch;
  await assert.rejects(client(transport).courses(), (e: unknown) => e instanceof CanvasError && e.kind === 'invalid');
  assert.equal(seen.length, 1);
});

test('unapproved routes and query parameters are refused without a request', async () => {
  const fake = fakeTransport(fixtureData());
  const c = client(fake.fetch);
  await assert.rejects(c['list']('/api/v1/conversations'), /unapproved Canvas route/);
  await assert.rejects(c['list']('/api/v1/courses/1/modules/2/items/3/mark_read'), /unapproved Canvas route/);
  await assert.rejects(c['list']('/api/v1/courses?include[]=syllabus_body&callback=x'), /unapproved query parameter/);
  await assert.rejects(c['list']('https://other.example/api/v1/courses'), /outside the Canvas origin/);
  assert.equal(fake.requests.length, 0);
});

test('a rejected token stops further requests until restart', async () => {
  let calls = 0;
  const transport = (async () => {
    calls++;
    return new Response('', { status: 401 });
  }) as typeof fetch;
  const c = client(transport);
  await assert.rejects(c.profile(), (e: unknown) => e instanceof CanvasError && e.kind === 'auth');
  await assert.rejects(c.courses(), (e: unknown) => e instanceof CanvasError && e.kind === 'auth');
  assert.equal(calls, 1);
});

test('a missing token fails with setup steps before any request; a rejected one says how to replace it', async () => {
  let calls = 0;
  const transport = (async () => { calls++; return new Response('', { status: 401 }); }) as typeof fetch;
  await assert.rejects(new CanvasClient(ORIGIN, '', { transport }).courses(), (e: unknown) =>
    e instanceof CanvasError && e.kind === 'auth' && /No Canvas access token/.test(e.message) && e.message.includes(`${ORIGIN}/profile/settings`));
  assert.equal(calls, 0);
  await assert.rejects(client(transport).courses(), (e: unknown) =>
    e instanceof CanvasError && /expired/.test(e.message) && !e.message.includes('token-123'));
});

test('forbidden and rate limited responses are distinguished and retried appropriately', async () => {
  let attempts = 0;
  const rateLimited = (async () => {
    attempts++;
    if (attempts === 1) return new Response('', { status: 429, headers: { 'retry-after': '0' } });
    return new Response(JSON.stringify({ id: 42 }));
  }) as typeof fetch;
  assert.deepEqual(await client(rateLimited).profile(), { id: 42 });
  assert.equal(attempts, 2);

  const forbidden = (async () => new Response('', { status: 403 })) as typeof fetch;
  await assert.rejects(client(forbidden).files(PROGRAMMING), (e: unknown) => e instanceof CanvasError && e.kind === 'forbidden');
});

test('transient network failures give up after bounded retries', async () => {
  let attempts = 0;
  const failing = (async () => {
    attempts++;
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  await assert.rejects(client(failing).profile(), (e: unknown) => e instanceof CanvasError && e.kind === 'network');
  assert.equal(attempts, 4);
});

test('calendar requests carry an explicit date range for the course', async () => {
  const fake = fakeTransport(fixtureData());
  const from = DateTime.fromISO('2026-09-01T00:00:00Z');
  await client(fake.fetch).calendarEvents(ALGEBRA, from, from.plus({ days: 10 }));
  const url = new URL(fake.requests[0]!.url);
  assert.equal(url.searchParams.get('start_date'), '2026-09-01');
  assert.equal(url.searchParams.get('end_date'), '2026-09-11');
  assert.deepEqual(url.searchParams.getAll('context_codes[]'), [`course_${ALGEBRA}`]);
});

test('citation URLs never carry signed parameters or foreign hosts', () => {
  const c = client(fetch);
  assert.equal(c.canonicalUrl('/courses/1', 'https://evil.example/?token=x'), `${ORIGIN}/courses/1`);
  assert.equal(c.canonicalUrl('/courses/1', `${ORIGIN}/courses/1?verifier=secret#x`), `${ORIGIN}/courses/1`);
  assert.equal(c.canonicalUrl('/courses/1', 'not a url'), `${ORIGIN}/courses/1`);
});

test('Link header parsing picks the next relation only', () => {
  assert.equal(nextLink('<https://a/x?page=2>; rel="next", <https://a/x?page=1>; rel="current"'), 'https://a/x?page=2');
  assert.equal(nextLink('<https://a/x?page=1>; rel="current"'), undefined);
  assert.equal(nextLink(null), undefined);
});

test('download destinations must be https on the Canvas origin and resolve to public addresses', async () => {
  const downloader = new SafeFileDownloader(ORIGIN, 'token');
  const file = { id: 1, display_name: 'a.pdf' };
  await assert.rejects(downloader.download({ ...file, url: 'http://canvas.example.edu/files/1' }), /not on the Canvas origin/);
  await assert.rejects(downloader.download({ ...file, url: 'https://storage.example/files/1' }), /not on the Canvas origin/);
  await assert.rejects(downloader.download({ ...file, url: `${ORIGIN}/files/1`, size: 30_000_000 }), /size limit/);
  await assert.rejects(new SafeFileDownloader('https://localhost', 'token').download({ ...file, url: 'https://localhost/files/1' }), /not a public host/);
});

test('private, loopback, and link-local addresses are not public', () => {
  assert.equal(isPublicAddress('93.184.216.34'), true);
  assert.equal(isPublicAddress('2606:2800:220:1:248:1893:25c8:1946'), true);
  for (const address of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '169.254.169.254', '::1', 'fe80::1', '::ffff:127.0.0.1', 'nonsense']) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('pinned download lookup supports Node automatic address-family selection', () => {
  const address = { address: '93.184.216.34', family: 4 };
  const lookup = pinnedLookup(address);
  lookup('canvas.example.edu', { all: true }, (error, result) => {
    assert.equal(error, null);
    assert.deepEqual(result, [address]);
  });
  lookup('canvas.example.edu', { all: false }, (error, result, family) => {
    assert.equal(error, null);
    assert.equal(result, address.address);
    assert.equal(family, address.family);
  });
});
