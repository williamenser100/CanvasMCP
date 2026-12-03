import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { smokeServer } from './smoke.js';

// Installs the packed npm tarball into an empty project, the way `npx` would,
// and speaks MCP to the installed binary. This catches packaging mistakes
// (missing files, wrong bin path, dev-only imports) that source tests cannot.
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

  await smokeServer('Installed npm package', join(app, 'node_modules', 'kth-canvas-mcp', 'dist', 'src', 'cli.js'), app, join(work, 'cache.sqlite'));
} finally {
  rmSync(work, { recursive: true, force: true });
}
