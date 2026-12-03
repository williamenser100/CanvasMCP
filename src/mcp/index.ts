import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as dotenv } from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { CanvasClient } from '../canvas/client.js';
import { SafeFileDownloader } from '../canvas/download.js';
import { defaultDatabasePath } from '../paths.js';
import { Syncer } from '../ingestion/sync.js';
import { Store } from '../storage/db.js';
import { startMcpHttp } from './http.js';
import { createCanvasMcpServer } from './server.js';
import { CanvasMcpService } from './service.js';

const location = dirname(fileURLToPath(import.meta.url));
const root = existsSync(resolve(location, '../../package.json')) ? resolve(location, '../..') : resolve(location, '../../..');
// A project .env is a development convenience. Installed copies (the Claude
// Desktop bundle, npx) receive settings as environment variables, which
// always take precedence over the file.
dotenv({ path: resolve(root, '.env'), quiet: true });

async function main(): Promise<void> {
  // Load config after the project .env, even when a desktop client chooses
  // another working directory.
  const { loadMcpConfig } = await import('./config.js');
  const config = loadMcpConfig();
  const configured = config.DATABASE_PATH;
  const databasePath = !configured ? defaultDatabasePath() :
    configured === ':memory:' || isAbsolute(configured) ? configured : resolve(root, configured);
  const store = new Store(databasePath);
  const canvas = new CanvasClient(config.CANVAS_BASE_URL, config.CANVAS_ACCESS_TOKEN);
  const syncer = new Syncer(canvas, new SafeFileDownloader(canvas.origin, config.CANVAS_ACCESS_TOKEN), store);
  const service = new CanvasMcpService(canvas, syncer, store, config.TIMEZONE);
  let connection: { close(): Promise<void> };
  try {
    connection = config.MCP_TRANSPORT === 'http' ? await startMcpHttp(service, config) :
      await serveStdio(() => createCanvasMcpServer(service), { onerror: () => console.error('MCP transport error.') });
  } catch (error) { store.close(); throw error; }
  if (!canvas.hasToken) console.error('No Canvas access token configured; tools will explain how to add one.');
  console.error(config.MCP_TRANSPORT === 'http' ? `Canvas MCP listening on http://${config.MCP_HOST}:${config.MCP_PORT}/mcp` : 'Canvas MCP ready on stdio.');
  let stopping = false;
  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    try { await connection.close(); }
    finally { store.close(); process.exit(0); }
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());
  if (config.MCP_TRANSPORT === 'stdio') process.stdin.once('end', () => void stop());
}

main().catch(error => {
  // Config errors only name variables. Other library errors may include
  // URLs/credentials, so startup reports their class only.
  console.error(error instanceof Error && error.name === 'ConfigError' ? error.message :
    `Canvas MCP failed to start (${error instanceof Error ? error.name : 'unknown error'}).`);
  process.exitCode = 1;
});
