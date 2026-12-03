import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, posix } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { CanvasClient, CanvasError } from './canvas/client.js';
import { APP_ID } from './paths.js';

// Interactive first-run setup for people who do not use the Claude Desktop
// bundle: it checks a Canvas token and registers the server with Claude
// Desktop and/or Claude Code, so nobody has to edit JSON or find paths.

export const SERVER_NAME = 'kth-canvas';
const DEFAULT_BASE_URL = 'https://canvas.kth.se';

export interface ServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function claudeDesktopConfigPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude', 'claude_desktop_config.json');
}

// The folder holding npx as the user's shell finds it. That is a stable
// location such as /opt/homebrew/bin, unlike process.execPath, which points
// into a versioned folder that a Node upgrade deletes.
export function npxFolder(path = process.env.PATH ?? '', fallbackNode = process.execPath): string {
  for (const folder of path.split(delimiter)) {
    if (!folder) continue;
    try { accessSync(join(folder, 'npx'), constants.X_OK); return folder; } catch { /* keep looking */ }
  }
  return dirname(fallbackNode);
}

// Desktop apps start servers with a minimal PATH, so the entry names npx by
// absolute path and puts its folder first on PATH for npx's own
// `#!/usr/bin/env node`. Windows cannot spawn npx.cmd directly, so it goes
// through cmd.
export function serverEntry(token: string, baseUrl: string, platform: NodeJS.Platform = process.platform, bin = platform === 'win32' ? '' : npxFolder()): ServerEntry {
  const env: Record<string, string> = { CANVAS_ACCESS_TOKEN: token };
  if (baseUrl !== DEFAULT_BASE_URL) env.CANVAS_BASE_URL = baseUrl;
  const npxArgs = ['-y', `${APP_ID}@latest`];
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'npx', ...npxArgs], env };
  // macOS and Linux paths, whichever system computes the entry.
  return { command: posix.join(bin, 'npx'), args: npxArgs, env: { ...env, PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` } };
}

// Adds or replaces only this server's entry and keeps everything else in the
// file. Refuses a file it cannot parse instead of overwriting it.
export function mergeDesktopConfig(existing: string | undefined, entry: ServerEntry): string {
  let config: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim()) {
    const parsed: unknown = JSON.parse(existing);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The Claude Desktop config is not a JSON object.');
    config = parsed as Record<string, unknown>;
  }
  const servers = config.mcpServers;
  if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers))) {
    throw new Error('mcpServers in the Claude Desktop config is not an object.');
  }
  config.mcpServers = { ...(servers as Record<string, unknown> | undefined), [SERVER_NAME]: entry };
  return `${JSON.stringify(config, null, 2)}\n`;
}

function writeDesktopConfig(path: string, entry: ServerEntry): void {
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const merged = mergeDesktopConfig(existing, entry);
  mkdirSync(dirname(path), { recursive: true });
  if (existing !== undefined) copyFileSync(path, `${path}.bak`);
  writeFileSync(path, merged, { mode: 0o600 });
  // The file now holds a token, so it is readable by this user only.
  chmodSync(path, 0o600);
}

function hasCommand(name: string): boolean {
  const probe = process.platform === 'win32' ? spawnSync('where', [name], { stdio: 'ignore' }) : spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' });
  return probe.status === 0;
}

function addToClaudeCode(entry: ServerEntry): boolean {
  // Replace an earlier registration (for example with an expired token).
  spawnSync('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME], { stdio: 'ignore', shell: process.platform === 'win32' });
  const env = Object.entries(entry.env).filter(([key]) => key !== 'PATH').flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  const launch = process.platform === 'win32' ? [entry.command, ...entry.args] : ['npx', ...entry.args];
  const result = spawnSync('claude', ['mcp', 'add', '--scope', 'user', ...env, SERVER_NAME, '--', ...launch],
    { stdio: 'ignore', shell: process.platform === 'win32' });
  return result.status === 0;
}

function openInBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(command as string, args as string[], { stdio: 'ignore', detached: true }).unref(); } catch { /* The URL is also printed. */ }
}

// Reads answers line by line from a queue, so piped or pasted input that
// arrives before a question is asked is kept rather than dropped.
class Prompter {
  private muted = false;
  private readonly lines: string[] = [];
  private waiting?: (line: string | undefined) => void;
  private ended = false;
  private readonly output = new Writable({
    write: (chunk, _encoding, done) => {
      if (!this.muted) process.stdout.write(chunk);
      done();
    },
  });
  private readonly rl = createInterface({ input: process.stdin, output: this.output, terminal: process.stdin.isTTY });

  constructor() {
    this.rl.on('line', line => {
      if (this.waiting) { const resolve = this.waiting; this.waiting = undefined; resolve(line); }
      else this.lines.push(line);
    });
    this.rl.on('close', () => { this.ended = true; this.waiting?.(undefined); });
  }

  // Resolves to undefined once input has ended (Ctrl-D or end of a pipe).
  async ask(question: string): Promise<string | undefined> {
    process.stdout.write(question);
    const queued = this.lines.shift();
    if (queued !== undefined) return queued.trim();
    if (this.ended) return undefined;
    const line = await new Promise<string | undefined>(resolve => { this.waiting = resolve; });
    return line?.trim();
  }

  async yes(question: string): Promise<boolean> {
    const answer = await this.ask(`${question} [Y/n] `);
    if (answer === undefined) throw new InputEnded();
    if (!process.stdin.isTTY) process.stdout.write(`${answer || 'y'}\n`);
    return !/^n/i.test(answer);
  }

  // The token is not echoed, so it does not stay visible on screen.
  async secret(question: string): Promise<string> {
    this.muted = true;
    try {
      const answer = await this.ask(question);
      if (answer === undefined) throw new InputEnded();
      return answer;
    } finally { this.muted = false; process.stdout.write('\n'); }
  }

  close(): void { this.rl.close(); }
}

class InputEnded extends Error {}

async function checkToken(baseUrl: string, token: string): Promise<{ ok: true; courses: number } | { ok: false; reason: string }> {
  const client = new CanvasClient(baseUrl, token);
  try {
    await client.profile();
    return { ok: true, courses: (await client.courses()).length };
  } catch (error) {
    if (error instanceof CanvasError && error.kind === 'auth') return { ok: false, reason: 'Canvas did not accept that token. Check that you copied all of it.' };
    return { ok: false, reason: 'Could not reach Canvas. Check your internet connection and try again.' };
  }
}

export async function runSetup(): Promise<number> {
  const baseUrl = new URL(process.env.CANVAS_BASE_URL || DEFAULT_BASE_URL).origin;
  const tokenPage = `${baseUrl}/profile/settings`;
  const prompt = new Prompter();
  try {
    console.log('\nKTH Canvas for Claude - setup\n');
    console.log('Tip: with Claude Desktop, the easiest install is the .mcpb file from');
    console.log('https://github.com/williamenser100/CanvasMCP/releases (double-click it, paste your token).\n');
    console.log('Step 1: create a Canvas access token.');
    console.log(`  1. Open ${tokenPage}`);
    console.log('  2. Under "Approved integrations", choose "+ New access token".');
    console.log('  3. Purpose: "Claude". Pick an expiry date, generate it and copy the token.\n');
    if (await prompt.yes('Open that page in your browser now?')) openInBrowser(tokenPage);

    let token = process.env.CANVAS_ACCESS_TOKEN?.trim() ?? '';
    for (;;) {
      if (!token) token = await prompt.secret('\nPaste your Canvas token (hidden) and press Enter: ');
      if (!token) { console.log('No token entered.'); continue; }
      process.stdout.write('Checking the token with Canvas... ');
      const check = await checkToken(baseUrl, token);
      if (check.ok) { console.log(`works, ${check.courses} active course(s).`); break; }
      console.log(`\n${check.reason}`);
      token = '';
      if (!(await prompt.yes('Try another token?'))) return 1;
    }

    console.log('\nStep 2: connect it to your apps.');
    const entry = serverEntry(token, baseUrl);
    const configured: string[] = [];
    const desktopPath = claudeDesktopConfigPath();
    const desktopInstalled = existsSync(dirname(desktopPath));
    if (desktopInstalled && await prompt.yes('Add it to Claude Desktop?')) {
      try {
        writeDesktopConfig(desktopPath, entry);
        configured.push('Claude Desktop (quit and reopen it)');
      } catch (error) {
        console.log(`Could not update ${desktopPath}: ${error instanceof Error ? error.message : 'unknown error'}`);
        console.log('Your existing file was left unchanged.');
      }
    }
    if (hasCommand('claude') && await prompt.yes('Add it to Claude Code?')) {
      if (addToClaudeCode(entry)) configured.push('Claude Code (start a new session)');
      else console.log('Claude Code did not accept the server. Run "claude mcp list" to check.');
    }

    if (configured.length) {
      console.log(`\nDone. Connected: ${configured.join(', ')}.`);
    } else {
      console.log('\nNo app was configured automatically. For another MCP client, add a stdio server with:');
      console.log(`  command: npx\n  args: ${entry.args.join(' ')}\n  environment: CANVAS_ACCESS_TOKEN=<your token>`);
    }
    console.log('Then try asking: "What is due this week on Canvas?"');
    console.log(`When the token expires, run "npx ${APP_ID} setup" again.\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof InputEnded)) throw error;
    console.log('\nSetup cancelled. Run it again when you are ready.');
    return 1;
  } finally {
    prompt.close();
  }
}
