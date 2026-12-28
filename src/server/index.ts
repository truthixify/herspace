import { loadConfig } from '../config.js';
import { auditSpriteEnvironment } from '../connectors/telemetry.js';
import { openDatabase } from '../storage/db.js';
import { createApp } from './app.js';

const config = loadConfig();
if (
  config.HERSPACE_CONNECTOR_MODE === 'live' &&
  !auditSpriteEnvironment(process.env, config).zeroKeysVerified
) {
  throw new Error('Provider credentials detected. Use connector identifiers only.');
}
const db = openDatabase(config.HERSPACE_DB_PATH);
const app = createApp({ db, config });
app.server.listen(config.PORT, config.HERSPACE_BIND_HOST, () => {
  console.log(`HerSpace listening on port ${config.PORT} (${config.HERSPACE_CONNECTOR_MODE})`);
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close();
  db.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
