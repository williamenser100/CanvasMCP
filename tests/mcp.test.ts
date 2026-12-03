import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client, InMemoryTransport, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { CanvasClient, CanvasError } from '../src/canvas/client.js';
import { MAX_FILE_BYTES } from '../src/canvas/download.js';
import { Syncer } from '../src/ingestion/sync.js';
import { loadMcpConfig } from '../src/mcp/config.js';
import { startMcpHttp } from '../src/mcp/http.js';
import { createCanvasMcpServer } from '../src/mcp/server.js';
import { HomeFileWriter } from '../src/mcp/files.js';
import { CanvasMcpService } from '../src/mcp/service.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

function setup(home?: string) {
  const data = fixtureData();
  data.moduleItems[7001]![1]!.title = 'Föreläsning 10: Regulatorstrukturer, IMC';
  data.pages[PROGRAMMING]![0]!.body += `<a href="/courses/${PROGRAMMING}/files/9001?verifier=SECRET">Lecture PDF</a>`;
  const transport = fakeTransport(data, { intercept: url => /\/courses\/101\/(pages|files)$/.test(url.pathname) ? new Response('', { status: 403 }) : undefined });
  const canvas = new CanvasClient(ORIGIN, 'fixture-token', { transport: transport.fetch });
  const downloader = new FakeDownloader(data);
  const store = new Store(':memory:');
  const syncer = new Syncer(canvas, downloader, store);
  const service = new CanvasMcpService(canvas, syncer, store, 'Europe/Stockholm', home ? new HomeFileWriter(home) : undefined);
  return { data, transport, downloader, store, syncer, service };
}

async function connect(service: CanvasMcpService) {
  const server = createCanvasMcpServer(service);
  const client = new Client({ name: 'canvas-tests', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return { client, server, async close() { await client.close(); await server.close(); } };
}

function output(result: CallToolResult): Record<string, unknown> {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

test('MCP config needs no settings; HTTP requires a separate strong token', () => {
  const config = loadMcpConfig({});
  assert.equal(config.CANVAS_ACCESS_TOKEN, '');
  assert.equal(config.CANVAS_BASE_URL, 'https://canvas.kth.se');
  assert.equal(config.DATABASE_PATH, undefined, 'the entrypoint chooses the per-user data folder');
  assert.equal(config.MCP_TRANSPORT, 'stdio');
  assert.equal(config.TIMEZONE, 'Europe/Stockholm');
  assert.equal(loadMcpConfig({ CANVAS_ACCESS_TOKEN: '  t  ', DATABASE_PATH: '' }).CANVAS_ACCESS_TOKEN, 't');
  assert.throws(() => loadMcpConfig({ CANVAS_ACCESS_TOKEN: 't', MCP_TRANSPORT: 'http' }), /MCP_AUTH_TOKEN/);
  assert.throws(() => loadMcpConfig({ CANVAS_ACCESS_TOKEN: 't', MCP_AUTH_TOKEN: 'short-secret' }), error =>
    error instanceof Error && !error.message.includes('short-secret'));
});

test('MCP cold-cache lecture retrieval follows denied listings to PDFs and exposes stable citations/resources', async t => {
  const env = setup();
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); });
  const { tools } = await connection.client.listTools();
  assert.equal(tools.length, 13);
  assert.ok(tools.filter(tool => !tool.name.startsWith('download_')).every(tool => tool.annotations?.readOnlyHint === true));
  assert.ok(tools.filter(tool => tool.name.startsWith('download_')).every(tool =>
    tool.annotations?.readOnlyHint === false && tool.annotations.destructiveHint === false && tool.annotations.idempotentHint === false));
  const courses = output(await connection.client.callTool({ name: 'list_courses', arguments: {} }));
  assert.equal((courses.courses as unknown[]).length, 2);
  assert.deepEqual(env.downloader.downloaded, [], 'course discovery never starts a full file sync');
  const result = output(await connection.client.callTool({ name: 'get_lecture_material', arguments: { course_id: PROGRAMMING, lecture_number: 10 } }));
  const sources = result.sources as { source_id: string; uri: string; text: string; page: number; url: string }[];
  const pdfPage = sources.find(source => source.page === 2)!;
  assert.match(pdfPage.text, /Recursion means/);
  assert.equal(pdfPage.url, `${ORIGIN}/courses/${PROGRAMMING}/files/9001`);
  assert.equal(result.has_document_text, true);
  assert.doesNotMatch(JSON.stringify(result), /verifier|SECRET/);
  assert.deepEqual(env.downloader.downloaded, [9001]);
  const secondConnection = await connect(env.service);
  try {
    const read = output(await secondConnection.client.callTool({ name: 'read_source', arguments: { source_id: pdfPage.source_id } }));
    assert.equal(read.text, pdfPage.text);
    const resource = await secondConnection.client.readResource({ uri: pdfPage.uri });
    assert.ok(JSON.stringify(resource).includes('Recursion means'));
  } finally { await secondConnection.close(); }
  const { prompts } = await connection.client.listPrompts();
  assert.equal(prompts[0]?.name, 'summarize_lecture');
  assert.ok(env.transport.requests.every(request => request.method === 'GET'));
});

test('MCP read_file paginates PDFs, reuses unchanged extraction, and removes cached text after a lock', async t => {
  const env = setup();
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); });
  const call = (from_page = 1) => connection.client.callTool({ name: 'read_file', arguments: { course_id: PROGRAMMING, file_id: 9001, from_page, page_count: 1 } });
  const first = output(await call());
  assert.equal(first.total_pages, 2);
  assert.equal(first.next_page, 2);
  const second = output(await call(2));
  assert.equal(second.next_page, null);
  assert.match(JSON.stringify(second.sources), /Recursion means/);
  assert.deepEqual(env.downloader.downloaded, [9001]);
  env.data.files[PROGRAMMING]![0]!.locked_for_user = true;
  const locked = output(await call());
  assert.deepEqual(locked.sources, []);
  assert.match(JSON.stringify(locked.unreadable), /locked/);
  assert.equal(env.store.search('recursion').length, 0);
  const old = await connection.client.callTool({ name: 'read_source', arguments: { source_id: '101:file:9001:2' } });
  assert.equal(old.isError, true);
});

test('MCP downloads original binary bytes into new home folders and supports a filename override', async t => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-download-test-'));
  const env = setup(home);
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); rmSync(home, { recursive: true, force: true }); });
  // Raw downloads do not need readable text or a supported extractor format.
  env.data.fileBytes[9001] = new Uint8Array([37, 80, 68, 70, 0, 255, 13, 10]);
  const first = output(await connection.client.callTool({ name: 'download_file', arguments: {
    course_id: PROGRAMMING, file_id: 9001, destination_dir: '~/Desktop/KTH/Gamla tentor', filename: 'Tenta åäö.pdf',
  } }));
  // The native realpath also expands Windows 8.3 short names (RUNNER~1), as the server does.
  assert.equal(first.path, join(realpathSync.native(home), 'Desktop', 'KTH', 'Gamla tentor', 'Tenta åäö.pdf'));
  assert.equal(first.filename, 'Tenta åäö.pdf');
  assert.equal(first.size, 8);
  assert.equal(first.url, `${ORIGIN}/courses/${PROGRAMMING}/files/9001`);
  assert.deepEqual(readFileSync(first.path as string), Buffer.from(env.data.fileBytes[9001]!));
  // Windows has no POSIX permission bits; files there inherit the user profile's ACL.
  if (process.platform !== 'win32') assert.equal(statSync(first.path as string).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(first), /SECRET|verifier|fixture-token/);
  const second = output(await connection.client.callTool({ name: 'download_file', arguments: {
    course_id: PROGRAMMING, file_id: 9002, destination_dir: home,
  } }));
  assert.equal(second.filename, 'notes.txt');
  assert.equal(second.size, env.data.fileBytes[9002]!.byteLength, 'return actual size rather than declared Canvas size');
  assert.deepEqual(readFileSync(second.path as string), Buffer.from(env.data.fileBytes[9002]!));
  assert.deepEqual(env.downloader.downloaded, [9001, 9002]);
  assert.ok(!env.transport.requests.some(r => /\/courses\/101\/files$/.test(new URL(r.url).pathname)));
  assert.deepEqual(readdirSync(join(home, 'Desktop/KTH/Gamla tentor')), ['Tenta åäö.pdf']);
  assert.deepEqual(env.store.existing(PROGRAMMING, 'file', '9001'), [], 'raw downloads do not run text extraction');
  env.data.files[PROGRAMMING]![0]!.locked_for_user = true;
  assert.equal((await connection.client.callTool({ name: 'download_file', arguments: {
    course_id: PROGRAMMING, file_id: 9001, destination_dir: home,
  } })).isError, true, 'each download checks current permissions');
  assert.deepEqual(env.downloader.downloaded, [9001, 9002]);
});

test('MCP downloads reject escapes, unsafe names, locked files and inactive courses without overwriting files', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'canvas-path-test-'));
  const home = join(parent, 'home');
  const writer = new HomeFileWriter(parent);
  await writer.directory(home);
  const outside = await writer.directory(join(parent, 'home-other'));
  symlinkSync(outside, join(home, 'escape'), 'dir');
  const env = setup(home);
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); rmSync(parent, { recursive: true, force: true }); });
  const call = (extra: Record<string, unknown> = {}) => connection.client.callTool({ name: 'download_file', arguments: {
    course_id: PROGRAMMING, file_id: 9001, destination_dir: home, ...extra,
  } });
  for (const destination_dir of [outside, '~/../home-other', 'relative/folder', join(home, 'escape/new/subfolder')]) {
    const result = await call({ destination_dir });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /home folder|absolute path/);
  }
  assert.deepEqual(readdirSync(outside), [], 'symlink escapes cannot create intermediate folders outside home');
  for (const filename of ['../escape.pdf', 'folder/file.pdf', 'folder\\file.pdf', '.', '..', 'bad\u0000.pdf', 'å'.repeat(128)]) {
    assert.equal((await call({ filename })).isError, true);
  }
  assert.equal((await call({ course_id: 999 })).isError, true);
  assert.equal((await call({ file_id: 9004 })).isError, true);
  assert.equal((await call({ file_id: 9999 })).isError, true);
  assert.equal((await call({ course_id: 202 })).isError, true, 'a file from another course cannot be downloaded');
  assert.deepEqual(env.downloader.downloaded, []);
  env.data.files[PROGRAMMING]![0]!.filename = '../unsafe.pdf';
  assert.equal((await call()).isError, true, 'Canvas metadata cannot supply a path');
  env.data.files[PROGRAMMING]![0]!.filename = 'intro.pdf';
  const existing = join(home, 'intro.pdf');
  writeFileSync(existing, 'keep this');
  const duplicate = await call();
  assert.equal(duplicate.isError, true);
  assert.match(JSON.stringify(duplicate.content), /already exists/);
  assert.equal(readFileSync(existing, 'utf8'), 'keep this');
  symlinkSync(join(outside, 'target.pdf'), join(home, 'link.pdf'));
  assert.equal((await call({ filename: 'link.pdf' })).isError, true);
  assert.equal(existsSync(join(outside, 'target.pdf')), false, 'a destination symlink is never followed');
  assert.deepEqual(readdirSync(home).sort(), ['escape', 'intro.pdf', 'link.pdf']);
});

test('MCP batch downloads preserve successes, report per-file errors, and handle 46 files in one call', async t => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-batch-test-'));
  const env = setup(home);
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(home, 'intro.pdf'), 'existing');
  const mixed = output(await connection.client.callTool({ name: 'download_files', arguments: {
    course_id: PROGRAMMING, file_ids: [9001, 9002, 9004, 9999, 9003], destination_dir: home,
  } }));
  assert.equal(mixed.downloaded_count, 2);
  assert.equal(mixed.failed_count, 3);
  const results = mixed.results as { file_id: number; status: string; error?: string; path?: string }[];
  assert.deepEqual(results.map(r => r.file_id), [9001, 9002, 9004, 9999, 9003]);
  assert.match(results[0]!.error!, /already exists/);
  assert.match(results[2]!.error!, /denied access/);
  assert.equal(readFileSync(join(home, 'intro.pdf'), 'utf8'), 'existing');
  assert.deepEqual(readFileSync(results[1]!.path!), Buffer.from(env.data.fileBytes[9002]!));
  assert.deepEqual(readFileSync(results[4]!.path!), Buffer.from(env.data.fileBytes[9003]!));
  assert.doesNotMatch(JSON.stringify(mixed), /SECRET|verifier|fixture-token/);
  const fileIds = Array.from({ length: 46 }, (_, i) => 10_000 + i);
  for (const id of fileIds) {
    env.data.files[PROGRAMMING]!.push({ ...env.data.files[PROGRAMMING]![0]!, id, filename: `tenta-${id}.pdf` });
    env.data.fileBytes[id] = new Uint8Array([id & 255, 0, 255]);
  }
  const batch = output(await connection.client.callTool({ name: 'download_files', arguments: {
    course_id: PROGRAMMING, file_ids: fileIds, destination_dir: '~/exams',
  } }));
  assert.equal(batch.downloaded_count, 46);
  assert.equal(batch.failed_count, 0);
  for (const id of fileIds) assert.deepEqual(readFileSync(join(home, `exams/tenta-${id}.pdf`)), Buffer.from(env.data.fileBytes[id]!));
  for (const file_ids of [[], [9001, 9001], [0], ['9001'], Array.from({ length: 101 }, (_, i) => i + 1)]) {
    assert.equal((await connection.client.callTool({ name: 'download_files', arguments: {
      course_id: PROGRAMMING, file_ids, destination_dir: home,
    } })).isError, true);
  }
});

test('MCP downloads leave no partial files on failure or size limit and concurrent saves never overwrite', async t => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-failure-test-'));
  const env = setup(home);
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); rmSync(home, { recursive: true, force: true }); });
  const call = (file_id: number) => connection.client.callTool({ name: 'download_file', arguments: {
    course_id: PROGRAMMING, file_id, destination_dir: home,
  } });
  delete env.data.fileBytes[9001];
  assert.equal((await call(9001)).isError, true);
  assert.deepEqual(readdirSync(home), []);
  env.data.fileBytes[9001] = new Uint8Array(MAX_FILE_BYTES + 1);
  const tooLarge = await call(9001);
  assert.equal(tooLarge.isError, true);
  assert.match(JSON.stringify(tooLarge.content), /20 MB/);
  assert.deepEqual(readdirSync(home), []);
  const simultaneous = await Promise.all([call(9002), call(9002)]);
  assert.equal(simultaneous.filter(r => r.isError === true).length, 1);
  assert.equal(simultaneous.filter(r => r.isError !== true).length, 1);
  assert.deepEqual(readFileSync(join(home, 'notes.txt')), Buffer.from(env.data.fileBytes[9002]!));
  assert.deepEqual(readdirSync(home), ['notes.txt']);
});

test('MCP batch token rejection preserves earlier downloads and skips the remaining network requests', async t => {
  const home = mkdtempSync(join(tmpdir(), 'canvas-auth-test-'));
  const env = setup(home);
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); rmSync(home, { recursive: true, force: true }); });
  const original = env.service.canvas.file.bind(env.service.canvas);
  const calls: number[] = [];
  t.mock.method(env.service.canvas, 'file', async (courseId: number, fileId: number) => {
    calls.push(fileId);
    if (fileId === 9001) throw new CanvasError('auth', 'PRIVATE diagnostic with verifier=SECRET');
    return original(courseId, fileId);
  });
  const batch = output(await connection.client.callTool({ name: 'download_files', arguments: {
    course_id: PROGRAMMING, file_ids: [9002, 9001, 9003], destination_dir: home,
  } }));
  assert.equal(batch.downloaded_count, 1);
  assert.equal(batch.failed_count, 2);
  assert.deepEqual(calls, [9002, 9001]);
  assert.deepEqual(readdirSync(home), ['notes.txt']);
  assert.doesNotMatch(JSON.stringify(batch), /PRIVATE|SECRET|verifier/);
  assert.match(JSON.stringify(batch), /Not attempted/);
});

test('MCP reading limits offer continuation and never hide long cached source text', async t => {
  const env = setup();
  env.data.fileBytes[9002] = new TextEncoder().encode('abcdefghij '.repeat(7000));
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); });
  const file = output(await connection.client.callTool({ name: 'read_file', arguments: { course_id: PROGRAMMING, file_id: 9002 } }));
  const continuation = file.continuation as { source_id: string; offset: number };
  assert.equal(continuation.offset, 60_000);
  let cursor: number | null = continuation.offset;
  let read = 60_000;
  while (cursor !== null) {
    const page = output(await connection.client.callTool({ name: 'read_source', arguments: { source_id: continuation.source_id, offset: cursor } }));
    read += (page.text as string).length;
    cursor = page.next_offset as number | null;
  }
  assert.equal(read, 76_999);
});

test('MCP refresh targets one course and reports partial coverage; invalid inputs and inactive sources fail', async t => {
  const env = setup();
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); });
  const summary = output(await connection.client.callTool({ name: 'refresh_cache', arguments: { course_id: PROGRAMMING } }));
  assert.equal(summary.courses, 1);
  assert.ok((summary.partialScopes as string[]).includes('101:file'));
  assert.ok(!env.transport.requests.some(r => /\/courses\/202\//.test(r.url)));
  const found = output(await connection.client.callTool({ name: 'search_course_content', arguments: { query: 'recursion', course_id: PROGRAMMING } }));
  assert.ok((found.results as unknown[]).length);
  assert.match(JSON.stringify(found.coverage), /partial coverage/);
  for (const args of [
    { name: 'read_file', arguments: { course_id: PROGRAMMING, file_id: 'https://evil.example' } },
    { name: 'get_lecture_material', arguments: { course_id: 999, lecture_number: 10 } },
    { name: 'get_assignments', arguments: { course_id: PROGRAMMING, from: '2026-02-30' } },
    { name: 'get_assignments', arguments: { from: '2026-10-10', to: '2026-10-01' } },
  ]) assert.equal((await connection.client.callTool(args)).isError, true);
  env.store.reconcile(undefined, 'course', new Set());
  env.store.recordSync('courses', { ok: true, coverage: '0 active' });
  const removed = await connection.client.callTool({ name: 'read_source', arguments: { source_id: '101:file:9001:2' } });
  assert.equal(removed.isError, true);
});

test('MCP HTTP guards credentials, host and origin; authenticated SDK client can read lectures', async t => {
  const env = setup();
  const token = 'mcp-test-access-token-with-32-characters';
  const http = await startMcpHttp(env.service, { MCP_AUTH_TOKEN: token, MCP_HOST: '127.0.0.1', MCP_PORT: 0,
    MCP_ALLOWED_HOSTS: '127.0.0.1,localhost', MCP_ALLOWED_ORIGINS: '' });
  const address = http.server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const client = new Client({ name: 'http-tests', version: '1' });
  t.after(async () => { await client.close(); await http.close(); env.store.close(); });
  assert.equal((await fetch(endpoint, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(endpoint, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' } })).status, 403);
  // fetch owns the Host header; use a raw HTTP request to exercise rebinding.
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(endpoint, { headers: { authorization: `Bearer ${token}`, host: 'evil.example' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(badHost, 403);
  assert.deepEqual(env.transport.requests, [], 'rejected HTTP requests never reach Canvas');
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const result = output(await client.callTool({ name: 'get_lecture_material', arguments: { course_id: PROGRAMMING, lecture_number: 10 } }));
  assert.match(JSON.stringify(result.sources), /Recursion means/);
});

test('MCP entrypoint speaks clean stdio from another cwd with only Canvas credentials', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'canvas-mcp-test-'));
  const database = join(directory, 'cache.sqlite');
  const store = new Store(database);
  store.upsert({ course_id: PROGRAMMING, type: 'course', remote_id: String(PROGRAMMING), title: 'Offline test course', url: `${ORIGIN}/courses/${PROGRAMMING}`, text: '', status: 'ok' });
  store.recordSync('courses', { ok: true, coverage: '1 active' });
  store.close();
  const client = new Client({ name: 'stdio-tests', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/mcp/index.ts')], cwd: directory, stderr: 'pipe',
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      CANVAS_BASE_URL: ORIGIN, CANVAS_ACCESS_TOKEN: 'stdio-dummy-token', DATABASE_PATH: database, MCP_TRANSPORT: 'stdio',
      LOG_LEVEL: 'info' } });
  let stderr = '';
  transport.stderr?.on('data', bytes => { stderr += String(bytes); });
  t.after(async () => { await client.close(); rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  const result = output(await client.callTool({ name: 'list_courses', arguments: {} }));
  assert.match(JSON.stringify(result), /Offline test course/);
  assert.match(stderr, /ready on stdio/);
  assert.doesNotMatch(stderr, /stdio-dummy-token/);
});

test('MCP entrypoint starts without a token and every tool explains how to add one', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'canvas-mcp-test-'));
  const client = new Client({ name: 'stdio-tests', version: '1' });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env.CANVAS_ACCESS_TOKEN;
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/mcp/index.ts')], cwd: directory, stderr: 'pipe',
    // An empty value overrides any token in a developer's project .env.
    env: { ...env, CANVAS_ACCESS_TOKEN: '', CANVAS_BASE_URL: ORIGIN, DATABASE_PATH: join(directory, 'cache.sqlite'), MCP_TRANSPORT: 'stdio' } });
  transport.stderr?.on('data', () => undefined);
  t.after(async () => { await client.close(); rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  const result = await client.callTool({ name: 'list_courses', arguments: {} });
  assert.equal(result.isError, true);
  const text = JSON.stringify(result.content);
  assert.match(text, /No Canvas access token is configured/);
  assert.match(text, new RegExp(`${ORIGIN}/profile/settings`));
  assert.match(text, /Settings > Extensions > KTH Canvas MCP > Configure/);
});

test('the Claude Desktop bundle manifest matches the package and the server', async t => {
  const manifest = JSON.parse(readFileSync(resolve('bundle/manifest.json'), 'utf8')) as {
    version: string; tools: { name: string }[]; prompts: { name: string }[];
    server: { entry_point: string; mcp_config: { env: Record<string, string> } }; user_config: Record<string, { sensitive?: boolean }>;
  };
  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string; bin: Record<string, string> };
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.server.entry_point, pkg.bin['kth-canvas-mcp']);
  assert.equal(manifest.server.mcp_config.env.CANVAS_ACCESS_TOKEN, '${user_config.canvas_token}');
  assert.equal(manifest.user_config.canvas_token?.sensitive, true, 'the token is stored in the OS keychain');

  const env = setup();
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); });
  assert.equal(connection.client.getServerVersion()?.version, pkg.version);
  const { tools } = await connection.client.listTools();
  assert.deepEqual(manifest.tools.map(tool => tool.name).sort(), tools.map(tool => tool.name).sort());
  const { prompts } = await connection.client.listPrompts();
  assert.deepEqual(manifest.prompts.map(prompt => prompt.name), prompts.map(prompt => prompt.name));
});
