import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { smokeServer } from './smoke.js';

// Builds dist/kth-canvas-mcp-<version>.mcpb, the one-click Claude Desktop
// install, then unpacks it and speaks MCP to the unpacked server.
//
// The bundle carries only production dependencies. Optional dependencies are
// left out: pdf.js's @napi-rs/canvas is a per-platform native module used only
// for rendering, and one bundle must work on macOS and Windows alike.
const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
const manifest = JSON.parse(readFileSync(join(root, 'bundle', 'manifest.json'), 'utf8')) as { version: string };
if (manifest.version !== pkg.version) throw new Error(`bundle/manifest.json version ${manifest.version} differs from package.json ${pkg.version}.`);

const shell = process.platform === 'win32';
const npm = shell ? 'npm.cmd' : 'npm';
const npx = shell ? 'npx.cmd' : 'npx';
const run = (command: string, args: string[], cwd = root) => execFileSync(command, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], shell }).toString();

const staging = join(root, 'build', 'bundle');
const output = join(root, 'dist', `kth-canvas-mcp-${pkg.version}.mcpb`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });

cpSync(join(root, 'bundle', 'manifest.json'), join(staging, 'manifest.json'));
cpSync(join(root, 'assets', 'icon.png'), join(staging, 'icon.png'));
for (const file of ['package.json', 'package-lock.json', 'README.md', 'LICENSE']) {
  if (existsSync(join(root, file))) cpSync(join(root, file), join(staging, file));
}
cpSync(join(root, 'dist', 'src'), join(staging, 'dist', 'src'), {
  recursive: true,
  // The connectivity check is a development tool that needs dev dependencies.
  filter: source => !/[\\/]mcp[\\/]check\.js$/.test(source),
});
run(npm, ['ci', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], staging);

// Files the server never loads: source maps, type declarations, and the
// pdf.js builds other than the legacy Node build used by the extractor.
const modules = join(staging, 'node_modules');
for (const unused of ['build', 'web', 'types', 'image_decoders', 'legacy/web', 'legacy/image_decoders']) {
  rmSync(join(modules, 'pdfjs-dist', unused), { recursive: true, force: true });
}
(function prune(folder: string): void {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) prune(path);
    else if (/\.(map|d\.ts|d\.mts|d\.cts)$/.test(name)) rmSync(path);
  }
})(modules);

run(npx, ['mcpb', 'validate', join(staging, 'manifest.json')]);
rmSync(output, { force: true });
run(npx, ['mcpb', 'pack', staging, output]);
console.log(`Built ${output} (${(statSync(output).size / 1_048_576).toFixed(1)} MB).`);

// Verify what a student would actually install.
const check = mkdtempSync(join(tmpdir(), 'kth-canvas-bundle-'));
try {
  const unpacked = join(check, 'bundle');
  run(npx, ['mcpb', 'unpack', output, unpacked]);
  await smokeServer('Unpacked bundle', join(unpacked, 'dist', 'src', 'cli.js'), check, join(check, 'cache.sqlite'));
} finally {
  rmSync(check, { recursive: true, force: true });
}
