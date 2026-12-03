import 'dotenv/config';
import { z } from 'zod';

// The connectivity check and MCP server share the same Canvas settings.
const canvasSchema = z.object({
  CANVAS_BASE_URL: z.url().default('https://canvas.kth.se'),
  // Optional at startup: without a token the server still starts and every
  // tool explains how to create one, which a student sees in the chat instead
  // of a bare "server failed" status.
  CANVAS_ACCESS_TOKEN: z.string().trim().default(''),
});

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type CanvasConfig = z.infer<typeof canvasSchema>;

function parse<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Only variable names are reported, never values, so a misconfigured
    // secret cannot leak through the startup error.
    const names = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new ConfigError(`Missing or invalid configuration: ${names.join(', ')}.`);
  }
  return result.data;
}

export function loadCanvasConfig(env: NodeJS.ProcessEnv = process.env): CanvasConfig {
  return parse(canvasSchema, env);
}
