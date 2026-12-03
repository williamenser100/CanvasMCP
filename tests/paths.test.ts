import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultDataDir } from '../src/paths.js';

test('the cache defaults to each platform\'s per-user data folder', () => {
  const home = '/home/student';
  assert.equal(defaultDataDir('darwin', {}, home), join(home, 'Library', 'Application Support', 'kth-canvas-mcp'));
  assert.equal(defaultDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\s\\AppData\\Local' }, home), join('C:\\Users\\s\\AppData\\Local', 'kth-canvas-mcp'));
  assert.equal(defaultDataDir('win32', {}, home), join(home, 'AppData', 'Local', 'kth-canvas-mcp'));
  assert.equal(defaultDataDir('linux', { XDG_DATA_HOME: '/data' }, home), join('/data', 'kth-canvas-mcp'));
  assert.equal(defaultDataDir('linux', {}, home), join(home, '.local', 'share', 'kth-canvas-mcp'));
});
