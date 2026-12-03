import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter } from 'node:path';
import { claudeDesktopConfigPath, mergeDesktopConfig, npxFolder, serverEntry } from '../src/setup.js';

test('Claude Desktop config is found in each platform\'s app folder', () => {
  const home = '/home/student';
  assert.equal(claudeDesktopConfigPath('darwin', {}, home), join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  assert.equal(claudeDesktopConfigPath('win32', { APPDATA: 'C:\\Users\\s\\AppData\\Roaming' }, home), join('C:\\Users\\s\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'));
  assert.equal(claudeDesktopConfigPath('linux', {}, home), join(home, '.config', 'Claude', 'claude_desktop_config.json'));
});

test('the server entry launches npx without relying on the desktop app\'s PATH', () => {
  const mac = serverEntry('tok', 'https://canvas.kth.se', 'darwin', '/opt/homebrew/bin');
  assert.equal(mac.command, '/opt/homebrew/bin/npx');
  assert.deepEqual(mac.args, ['-y', 'kth-canvas-mcp@latest']);
  assert.equal(mac.env.CANVAS_ACCESS_TOKEN, 'tok');
  assert.match(mac.env.PATH!, /^\/opt\/homebrew\/bin:/);
  assert.equal(mac.env.CANVAS_BASE_URL, undefined, 'the KTH default is not repeated');
  const win = serverEntry('tok', 'https://canvas.example.edu', 'win32');
  assert.deepEqual([win.command, ...win.args], ['cmd', '/c', 'npx', '-y', 'kth-canvas-mcp@latest']);
  assert.equal(win.env.CANVAS_BASE_URL, 'https://canvas.example.edu');
});

test('merging keeps other servers and settings, replaces only our entry, and refuses unreadable files', () => {
  const entry = serverEntry('new', 'https://canvas.kth.se', 'linux', '/usr/bin');
  const existing = JSON.stringify({ preferences: { theme: 'dark' }, mcpServers: { other: { command: 'x' }, 'kth-canvas': { command: 'old' } } });
  const merged = JSON.parse(mergeDesktopConfig(existing, entry));
  assert.deepEqual(merged.preferences, { theme: 'dark' });
  assert.deepEqual(merged.mcpServers.other, { command: 'x' });
  assert.deepEqual(merged.mcpServers['kth-canvas'], entry);
  assert.deepEqual(Object.keys(JSON.parse(mergeDesktopConfig(undefined, entry)).mcpServers), ['kth-canvas']);
  assert.deepEqual(Object.keys(JSON.parse(mergeDesktopConfig('  ', entry)).mcpServers), ['kth-canvas']);
  assert.throws(() => mergeDesktopConfig('{ broken', entry));
  assert.throws(() => mergeDesktopConfig('[]', entry), /not a JSON object/);
  assert.throws(() => mergeDesktopConfig('{"mcpServers": []}', entry), /not an object/);
});

test('npx is located on PATH, not in the versioned folder of the running Node', { skip: process.platform === 'win32' }, () => {
  const empty = mkdtempSync(join(tmpdir(), 'npx-empty-'));
  const stable = mkdtempSync(join(tmpdir(), 'npx-stable-'));
  try {
    writeFileSync(join(stable, 'npx'), '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(npxFolder([empty, '', stable].join(delimiter), '/opt/homebrew/Cellar/node/25.4.0/bin/node'), stable);
    assert.equal(npxFolder(empty, '/usr/local/node/bin/node'), '/usr/local/node/bin');
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(stable, { recursive: true, force: true });
  }
});
