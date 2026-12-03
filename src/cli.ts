#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';

// One command for everything an installed copy does:
//   kth-canvas-mcp          run the MCP server on stdio (what clients launch)
//   kth-canvas-mcp setup    check a Canvas token and connect Claude apps
const command = process.argv[2];

if (command === 'setup') {
  const { runSetup } = await import('./setup.js');
  process.exitCode = await runSetup();
} else if (command === '--version' || command === '-v') {
  // dist/src/cli.js when installed, src/cli.ts in development.
  const built = new URL('../../package.json', import.meta.url);
  const path = existsSync(built) ? built : new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as { version: string };
  console.log(pkg.version);
} else if (command === '--help' || command === '-h' || command === 'help') {
  console.log(`Usage:
  npx kth-canvas-mcp setup   Connect your Canvas account to Claude Desktop or Claude Code
  npx kth-canvas-mcp         Run the MCP server on stdio (MCP clients start this for you)`);
} else if (command === undefined) {
  await import('./mcp/index.js');
} else {
  console.error(`Unknown command "${command}". Run "npx kth-canvas-mcp --help".`);
  process.exitCode = 2;
}
