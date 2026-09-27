import 'dotenv/config';
import { IANAZone } from 'luxon';
import { z } from 'zod';

// Canvas settings are validated on their own so `npm run check:canvas` works
// before Slack or model credentials exist.
const canvasSchema = z.object({
  CANVAS_BASE_URL: z.url().default('https://canvas.kth.se'),
  CANVAS_ACCESS_TOKEN: z.string().min(1),
});

const appSchema = canvasSchema.extend({
  SLACK_BOT_TOKEN: z.string().startsWith('xoxb-'),
  SLACK_APP_TOKEN: z.string().startsWith('xapp-'),
  // Both allowlists are mandatory: without them the app fails closed at startup.
  SLACK_ALLOWED_TEAM_ID: z.string().min(1),
  SLACK_ALLOWED_USER_ID: z.string().min(1),
  MODEL_PROVIDER: z.literal('anthropic').default('anthropic'),
  MODEL_NAME: z.string().min(1).default('claude-opus-5'),
  ANTHROPIC_API_KEY: z.string().min(1),
  DATABASE_PATH: z.string().min(1).default('./data/canvaschatter.sqlite'),
  TIMEZONE: z
    .string()
    .default('Europe/Stockholm')
    .refine((zone) => IANAZone.isValidZone(zone), 'TIMEZONE must be a valid IANA zone'),
  SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(60).default(900),
});

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type CanvasConfig = z.infer<typeof canvasSchema>;
export type Config = z.infer<typeof appSchema>;

function parse<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Only variable names are reported, never values, so a misconfigured
    // secret cannot leak through the startup error.
    const names = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new ConfigError(`Missing or invalid configuration: ${names.join(', ')}. Copy .env.example to .env and fill in the values.`);
  }
  return result.data;
}

export function loadCanvasConfig(env: NodeJS.ProcessEnv = process.env): CanvasConfig {
  return parse(canvasSchema, env);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parse(appSchema, env);
}
