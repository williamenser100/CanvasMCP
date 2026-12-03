import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const APP_ID = 'kth-canvas-mcp';

// The cache lives in the conventional per-user data folder, so it survives
// reinstalls and never lands inside an installed package or bundle, which a
// desktop client may replace or keep read-only.
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', APP_ID);
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), APP_ID);
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), APP_ID);
}

export function defaultDatabasePath(): string {
  return join(defaultDataDir(), 'cache.sqlite');
}

// package.json sits two folders above the compiled dist/src and one above
// src when running from source.
export function packageVersion(): string {
  for (const candidate of ['../../package.json', '../package.json']) {
    const url = new URL(candidate, import.meta.url);
    if (existsSync(url)) return (JSON.parse(readFileSync(url, 'utf8')) as { version: string }).version;
  }
  return '0.0.0';
}
