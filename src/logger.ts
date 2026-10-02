// Routine logs carry event names and counts only. Course text, tokens, signed
// URLs, and Slack message bodies are never passed in, so a log file can be
// shared when debugging without exposing anything private.
type Fields = Record<string, string | number | boolean | null | undefined>;

// LOG_LEVEL=silent turns routine output off (used by the test suite).
const silent = process.env.LOG_LEVEL === 'silent';
let stderrOnly = false;

// MCP stdio reserves stdout for protocol messages, including during sync.
export function useStderrLogging(): void {
  stderrOnly = true;
}

function line(level: string, message: string, fields?: Fields): string {
  const extra = fields ? ' ' + JSON.stringify(fields) : '';
  return `${new Date().toISOString()} ${level} ${message}${extra}`;
}

export const log = {
  info(message: string, fields?: Fields): void {
    if (!silent) (stderrOnly ? console.error : console.log)(line('info', message, fields));
  },
  warn(message: string, fields?: Fields): void {
    if (!silent) console.warn(line('warn', message, fields));
  },
  error(message: string, fields?: Fields): void {
    if (!silent) console.error(line('error', message, fields));
  },
};

// Error messages from libraries may echo request details. Only the error's
// class and a short message are logged, so a failing Canvas call never writes
// a bearer token or a signed download URL to the log.
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message.slice(0, 200)}`;
  return String(error).slice(0, 200);
}
