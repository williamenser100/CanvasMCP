import { IANAZone } from 'luxon';
import { z } from 'zod';
import { ConfigError, loadCanvasConfig } from '../config.js';

const schema = z.object({
  // Unset means the per-user data folder; see defaultDatabasePath.
  DATABASE_PATH: z.string().trim().optional(),
  TIMEZONE: z.string().default('Europe/Stockholm').refine(zone => IANAZone.isValidZone(zone)),
  MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  MCP_HOST: z.string().min(1).default('127.0.0.1'),
  MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  MCP_AUTH_TOKEN: z.string().min(32).optional(),
  MCP_ALLOWED_HOSTS: z.string().default('localhost,127.0.0.1,[::1]'),
  MCP_ALLOWED_ORIGINS: z.string().default(''),
}).superRefine((value, ctx) => {
  if (value.MCP_TRANSPORT === 'http' && !value.MCP_AUTH_TOKEN) {
    ctx.addIssue({ code: 'custom', path: ['MCP_AUTH_TOKEN'], message: 'HTTP requires a separate access token.' });
  }
});

export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env) {
  // An empty optional setting in .env.example means "unset".
  const parsed = schema.safeParse({ ...env, MCP_AUTH_TOKEN: env.MCP_AUTH_TOKEN || undefined, DATABASE_PATH: env.DATABASE_PATH || undefined });
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map(issue => issue.path.join('.')))];
    throw new ConfigError(`Missing or invalid MCP configuration: ${names.join(', ')}.`);
  }
  return { ...loadCanvasConfig(env), ...parsed.data };
}

export type McpConfig = ReturnType<typeof loadMcpConfig>;
