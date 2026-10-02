import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Client, InMemoryTransport, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { CanvasClient } from '../src/canvas/client.js';
import { Syncer } from '../src/ingestion/sync.js';
import { loadMcpConfig } from '../src/mcp/config.js';
import { startMcpHttp } from '../src/mcp/http.js';
import { createCanvasMcpServer } from '../src/mcp/server.js';
import { CanvasMcpService } from '../src/mcp/service.js';
import { Store } from '../src/storage/db.js';
import { FakeDownloader, fakeTransport, fixtureData, ORIGIN, PROGRAMMING } from './fixtures/canvas.js';

function setup() {
  const data = fixtureData();
  data.moduleItems[7001]![1]!.title = 'Föreläsning 10: Regulatorstrukturer, IMC';
  data.pages[PROGRAMMING]![0]!.body += `<a href="/courses/${PROGRAMMING}/files/9001?verifier=SECRET">Lecture PDF</a>`;
  const transport = fakeTransport(data, { intercept: url => /\/courses\/101\/(pages|files)$/.test(url.pathname) ? new Response('', { status: 403 }) : undefined });
  const canvas = new CanvasClient(ORIGIN, 'fixture-token', { transport: transport.fetch });
  const downloader = new FakeDownloader(data);
  const store = new Store(':memory:');
  const syncer = new Syncer(canvas, downloader, store);
  const service = new CanvasMcpService(canvas, syncer, store, 'Europe/Stockholm');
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

test('MCP config requires only Canvas credentials; HTTP requires a separate strong token', () => {
  const config = loadMcpConfig({ CANVAS_ACCESS_TOKEN: 't' });
  assert.equal(config.MCP_TRANSPORT, 'stdio');
  assert.equal(config.TIMEZONE, 'Europe/Stockholm');
  assert.throws(() => loadMcpConfig({ CANVAS_ACCESS_TOKEN: 't', MCP_TRANSPORT: 'http' }), /MCP_AUTH_TOKEN/);
  assert.throws(() => loadMcpConfig({ CANVAS_ACCESS_TOKEN: 't', MCP_AUTH_TOKEN: 'short-secret' }), error =>
    error instanceof Error && !error.message.includes('short-secret'));
});

test('MCP cold-cache lecture retrieval follows denied listings to PDFs and exposes stable citations/resources', async t => {
  const env = setup();
  const connection = await connect(env.service);
  t.after(async () => { await connection.close(); env.store.close(); });
  const { tools } = await connection.client.listTools();
  assert.equal(tools.length, 11);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint === true));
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

test('npm MCP entrypoint speaks clean stdio from another cwd without Slack or Anthropic credentials', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'canvas-mcp-test-'));
  const database = join(directory, 'cache.sqlite');
  const store = new Store(database);
  store.upsert({ course_id: PROGRAMMING, type: 'course', remote_id: String(PROGRAMMING), title: 'Offline test course', url: `${ORIGIN}/courses/${PROGRAMMING}`, text: '', status: 'ok' });
  store.recordSync('courses', { ok: true, coverage: '1 active' });
  store.close();
  const client = new Client({ name: 'stdio-tests', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('src/mcp/index.ts')], cwd: directory, stderr: 'pipe',
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      CANVAS_BASE_URL: ORIGIN, CANVAS_ACCESS_TOKEN: 'stdio-dummy-token', DATABASE_PATH: database, MCP_TRANSPORT: 'stdio',
      SLACK_BOT_TOKEN: '', SLACK_APP_TOKEN: '', ANTHROPIC_API_KEY: '', LOG_LEVEL: 'info' } });
  let stderr = '';
  transport.stderr?.on('data', bytes => { stderr += String(bytes); });
  t.after(async () => { await client.close(); rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  const result = output(await client.callTool({ name: 'list_courses', arguments: {} }));
  assert.match(JSON.stringify(result), /Offline test course/);
  assert.match(stderr, /ready on stdio/);
  assert.doesNotMatch(stderr, /stdio-dummy-token/);
});
