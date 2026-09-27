import { AnthropicProvider } from './assistant/anthropic.js';
import { Answerer } from './assistant/answer.js';
import { CanvasClient } from './canvas/client.js';
import { SafeFileDownloader } from './canvas/download.js';
import { ConfigError, loadConfig } from './config.js';
import { Syncer } from './ingestion/sync.js';
import { describeError, log } from './logger.js';
import { createSlackApp } from './slack/app.js';
import { Store } from './storage/db.js';

const config = (() => {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
})();
const store = new Store(config.DATABASE_PATH);
const canvas = new CanvasClient(config.CANVAS_BASE_URL, config.CANVAS_ACCESS_TOKEN);
const downloader = new SafeFileDownloader(canvas.origin, config.CANVAS_ACCESS_TOKEN);
const syncer = new Syncer(canvas, downloader, store);
const provider = new AnthropicProvider(config.ANTHROPIC_API_KEY, config.MODEL_NAME);
const answerer = new Answerer(provider, store, syncer, config.TIMEZONE);
const app = createSlackApp({
  botToken: config.SLACK_BOT_TOKEN,
  appToken: config.SLACK_APP_TOKEN,
  allowedTeam: config.SLACK_ALLOWED_TEAM_ID,
  allowedUser: config.SLACK_ALLOWED_USER_ID,
  zone: config.TIMEZONE,
  store,
  syncer,
  answerer,
});

await app.start();
log.info('slack.connected', { model: provider.name, syncIntervalSeconds: config.SYNC_INTERVAL_SECONDS });

const runSync = () => syncer.sync().catch((error: unknown) => log.error('sync.failed', { error: describeError(error) }));
void runSync();
const timer = setInterval(runSync, config.SYNC_INTERVAL_SECONDS * 1000);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('shutdown', { signal });
  clearInterval(timer);
  try {
    await app.stop();
  } finally {
    // A sync in progress commits per group, so closing here loses at most the
    // group currently being fetched.
    store.close();
    process.exit(0);
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(signal));
