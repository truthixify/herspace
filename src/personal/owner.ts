import { checkRuntime, verifyFreshStore } from './install.js';
import { isAbsolute } from 'node:path';
import type { PersonalGate } from '../access/sessions.js';
import { loadConfig } from '../config.js';
import { auditSpriteEnvironment } from '../connectors/telemetry.js';
import { createApp } from '../server/app.js';
import { bindingSchema, openOwnerStore } from './store.js';

class StartupError extends Error {}

export function ownerConfiguration(env: NodeJS.ProcessEnv) {
  if (
    env.HERSPACE_SURFACE !== 'personal' ||
    env.HERSPACE_CONNECTOR_MODE !== 'live' ||
    env.HERSPACE_DEMO_MODE !== 'false'
  )
    throw new StartupError(
      'Owner startup requires HERSPACE_SURFACE=personal, HERSPACE_CONNECTOR_MODE=live and HERSPACE_DEMO_MODE=false.',
    );
  if (
    Object.keys(env).some((name) =>
      /^HERSPACE_(CLOCK|NOW|FIXTURE|PREVIEW|SIMULATE|LOCAL_|TEST)/i.test(name),
    )
  )
    throw new StartupError('Development settings cannot be used in a personal service.');
  const binding = bindingSchema.safeParse({
    owner: env.HERSPACE_OWNER_ID,
    environment: env.HERSPACE_ENVIRONMENT_ID,
  });
  if (!binding.success)
    throw new StartupError('Set the verified account and environment identifiers.');
  let config;
  try {
    config = loadConfig({ ...env, HERSPACE_DB_PATH: env.HERSPACE_DB_PATH ?? '/data/herspace.db' });
  } catch {
    throw new StartupError('Check the personal service configuration.');
  }
  if (!isAbsolute(config.HERSPACE_DB_PATH) || !auditSpriteEnvironment(env, config).zeroKeysVerified)
    throw new StartupError('Use private durable storage and connector identifiers only.');
  return { config, binding: binding.data };
}

export function createOwnerService(gate: PersonalGate, env: NodeJS.ProcessEnv = process.env) {
  const { binding, config } = ownerConfiguration(env);
  if (
    !gate ||
    gate.synthetic ||
    gate.environment !== binding.environment ||
    typeof gate.authorize !== 'function' ||
    typeof gate.scheduler !== 'function' ||
    !gate.active?.()
  )
    throw new StartupError(
      'Personal startup requires an active owner and device authorization service.',
    );
  const db = openOwnerStore(config.HERSPACE_DB_PATH, binding);
  try {
    const app = createApp({ db, gate, config, env });
    return {
      server: app.server,
      close: async () => {
        try {
          await app.close();
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

if (import.meta.main) {
  try {
    const { config, binding } = ownerConfiguration(process.env);
    const action = process.argv[2];
    if (action === '--provision' || action === '--check-service') {
      const setup = verifyFreshStore(config, binding, action === '--provision');
      const ready =
        action === '--check-service' && (await checkRuntime(config, binding, setup.schema));
      console.log(JSON.stringify({ ...setup, ready }));
    } else {
      openOwnerStore(config.HERSPACE_DB_PATH, binding).close();
      console.log('Personal storage preflight passed. No service was started.');
    }
  } catch (error) {
    console.error(
      error instanceof StartupError
        ? error.message
        : 'Unrecognized personal storage or account binding. Check the private volume.',
    );
    process.exitCode = 1;
  }
}
