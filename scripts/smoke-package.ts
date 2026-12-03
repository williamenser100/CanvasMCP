import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// Installs the packed npm tarball into an empty project, the way `npx` would,
// and speaks MCP to the installed binary. This catches packaging mistakes
// (missing files, wrong bin path, dev-only imports) that source tests cannot.
// With CANVAS_ACCESS_TOKEN set it also lists real courses; without it, it
// checks that the server starts and explains how to add a token.
const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'kth-canvas-smoke-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (args: string[], cwd: string) => execFileSync(npm, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' }).toString();

try {
  run(['pack', '--pack-destination', work], root);
  const tarball = readdirSync(work).find(name => name.endsWith('.tgz'));
  if (!tarball) throw new Error('npm pack produced no tarball.');
  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"smoke","private":true}');
  run(['install', '--no-audit', '--no-fund', join(work, tarball)], app);

  const token = process.env.CANVAS_ACCESS_TOKEN ?? '';
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(app, 'node_modules', 'kth-canvas-mcp', 'dist', 'src', 'cli.js')],
    cwd: app,
    stderr: 'pipe',
    env: { ...env, CANVAS_ACCESS_TOKEN: token, DATABASE_PATH: join(work, 'cache.sqlite') },
  });
  let stderr = '';
  transport.stderr?.on('data', bytes => { stderr += String(bytes); });
  const client = new Client({ name: 'package-smoke', version: '1' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (tools.length !== 13) throw new Error(`Expected 13 tools, got ${tools.length}.`);
    const courses = await client.callTool({ name: 'list_courses', arguments: {} }, { timeout: 180_000 });
    const text = JSON.stringify(courses.content);
    if (token) {
      if (courses.isError) throw new Error(`list_courses failed: ${text}`);
      console.log(`Installed package OK: ${tools.length} tools, ${(courses.structuredContent as { courses: unknown[] }).courses.length} courses.`);
    } else {
      if (!courses.isError || !text.includes('No Canvas access token')) throw new Error(`Expected setup steps without a token, got: ${text}`);
      console.log(`Installed package OK: ${tools.length} tools; without a token it explains setup.`);
    }
    if (/ExperimentalWarning/.test(stderr)) throw new Error('The server printed an ExperimentalWarning.');
  } finally {
    await client.close();
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
