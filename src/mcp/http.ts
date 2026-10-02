import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { hostHeaderValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { McpConfig } from './config.js';
import { createCanvasMcpServer } from './server.js';
import type { CanvasMcpService } from './service.js';

function deny(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: message }));
}

export async function startMcpHttp(service: CanvasMcpService, config: Pick<McpConfig,
  'MCP_AUTH_TOKEN' | 'MCP_HOST' | 'MCP_PORT' | 'MCP_ALLOWED_HOSTS' | 'MCP_ALLOWED_ORIGINS'>) {
  if (!config.MCP_AUTH_TOKEN || config.MCP_AUTH_TOKEN.length < 32) throw new Error('HTTP mode requires MCP_AUTH_TOKEN (at least 32 characters).');
  const tokenHash = createHash('sha256').update(`Bearer ${config.MCP_AUTH_TOKEN}`).digest();
  const allowedHosts = config.MCP_ALLOWED_HOSTS.split(',').map(h => h.trim()).filter(Boolean);
  const allowedOrigins = new Set(config.MCP_ALLOWED_ORIGINS.split(',').map(h => h.trim()).filter(Boolean));
  const validateHost = hostHeaderValidation(allowedHosts);
  const handler = createMcpHandler(() => createCanvasMcpServer(service));
  const handle = toNodeHandler(handler, { onerror: () => console.error('MCP HTTP request failed.') });
  const server = createServer((request, response) => {
    if (!validateHost(request, response)) return;
    response.setHeader('cache-control', 'no-store');
    if (request.headers.origin && !allowedOrigins.has(request.headers.origin)) {
      deny(response, 403, 'Origin is not allowed.'); return;
    }
    if (request.url !== '/mcp') { deny(response, 404, 'Not found.'); return; }
    const suppliedHash = createHash('sha256').update(request.headers.authorization ?? '').digest();
    if (!timingSafeEqual(tokenHash, suppliedHash)) {
      response.setHeader('www-authenticate', 'Bearer realm="canvas-mcp"');
      deny(response, 401, 'MCP authorization required.'); return;
    }
    if (!['POST', 'GET', 'DELETE'].includes(request.method ?? '')) {
      response.setHeader('allow', 'POST, GET, DELETE'); deny(response, 405, 'Method not allowed.'); return;
    }
    if (Number(request.headers['content-length'] ?? 0) > 1_048_576) { deny(response, 413, 'Request too large.'); return; }
    void handle(request, response).catch(() => {
      if (!response.headersSent) deny(response, 500, 'MCP request failed.');
      else response.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.MCP_PORT, config.MCP_HOST, () => { server.off('error', reject); resolve(); });
  });
  return { server, async close() {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await handler.close();
  } };
}
