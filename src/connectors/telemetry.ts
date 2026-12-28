import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { type Config, loadConfig } from '../config.js';
import { repositories, type Trace } from '../storage/repositories.js';
import { transaction } from '../storage/db.js';

export function connectorIds(config: Config) {
  return {
    box: config.HERSPACE_BOX_CONN_ID,
    deepgram: config.HERSPACE_DEEPGRAM_CONN_ID,
    pinecone: config.HERSPACE_PINECONE_CONN_ID,
    llm: config.HERSPACE_LLM_CONN_ID,
    workos: config.HERSPACE_WORKOS_CONN_ID,
  };
}

const sensitive =
  /^(?:HERSPACE_(?:PUSH|APNS|FCM|VAPID)|BOX|DEEPGRAM|PINECONE|OPENAI|ANTHROPIC|OPENROUTER|GEMINI|WORKOS|LLM)_|(?:^|_)(?:API_KEY|TOKEN|SECRET|PRIVATE_KEY|PASSWORD)$/i;

export function auditSpriteEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  config: Config = loadConfig(env),
) {
  const leakedKeyNames = Object.keys(env)
    .filter((name) => sensitive.test(name))
    .sort();
  const mode = config.HERSPACE_CONNECTOR_MODE;
  const configuredConnectors = Object.entries(connectorIds(config)).flatMap(
    ([provider, connectionId]) =>
      connectionId || (globalThis.__HERSPACE_DEV__ && mode === 'preview' && provider !== 'workos')
        ? [
            {
              provider,
              connectionId: connectionId ?? (globalThis.__HERSPACE_DEV__ ? 'preview' : undefined),
              mode,
            },
          ]
        : [],
  );
  return {
    zeroKeysVerified: leakedKeyNames.length === 0,
    leakedKeyNames,
    configuredConnectors,
    spriteHost: hostname(),
    spriteId: env.SPRITE_ID ?? env.SPRITE_NAME ?? null,
    region: env.SPRITE_REGION ?? env.FLY_REGION ?? null,
    gatewayBaseUrl: config.HERSPACE_GATEWAY_BASE_URL,
    dbPath: config.HERSPACE_DB_PATH,
    mode,
  };
}

const traceLimit = 40;
export function recordTrace(db: DatabaseSync, trace: Trace) {
  transaction(db, () => {
    repositories(db).traces.create(trace);
    db.prepare(
      'DELETE FROM connector_traces WHERE rowid IN (SELECT rowid FROM connector_traces ORDER BY rowid DESC LIMIT -1 OFFSET ?)',
    ).run(traceLimit);
  });
}
