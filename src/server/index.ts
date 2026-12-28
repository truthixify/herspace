import '../demo/enable.js';
import { createLocalAccess } from '../access/service.js';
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
const localService = (config.HERSPACE_SURFACE ?? 'managed') !== 'development';
if (config.HERSPACE_CONNECTOR_MODE === 'live' || config.HERSPACE_SURFACE === 'personal')
  throw new Error('Personal startup requires an approved owner and device authorization adapter.');
if (process.env.HERSPACE_BIND_HOST && config.HERSPACE_BIND_HOST !== '127.0.0.1')
  throw new Error('Run local fixtures on 127.0.0.1 only.');
const db = localService ? null : openDatabase(config.HERSPACE_DB_PATH);
const app = db
  ? createApp({ db, config })
  : createLocalAccess({
      directory: config.HERSPACE_DB_PATH + '-access',
      sampleOnly: config.HERSPACE_SURFACE === 'sample',
      capacity: config.HERSPACE_LOCAL_CAPACITY,
    });
app.server.listen(config.PORT, '127.0.0.1', () => {
  console.log(`HerSpace listening on port ${config.PORT} (${config.HERSPACE_CONNECTOR_MODE})`);
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close();
  db?.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
