import { CanvasClient, CanvasError, TOKEN_INVALID_MESSAGE } from '../src/canvas/client.js';
import { ConfigError, loadCanvasConfig } from '../src/config.js';

// Verifies the Canvas token without printing who the user is or which courses
// they take. Only Canvas configuration is required, so this runs before Slack
// or model credentials exist.
let config;
try {
  config = loadCanvasConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}
const client = new CanvasClient(config.CANVAS_BASE_URL, config.CANVAS_ACCESS_TOKEN);
try {
  await client.profile();
  const courses = await client.courses();
  console.log(`Canvas connection OK: ${courses.length} active course(s) visible to this token.`);
} catch (error) {
  if (error instanceof CanvasError && error.kind === 'auth') {
    console.error(TOKEN_INVALID_MESSAGE);
  } else {
    console.error(`Canvas check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(1);
}
