import { isMainThread } from 'node:worker_threads';
import { matchEvent } from '../connectors/audit.js';
import { OwnerProviders } from './providers.js';
import { delegationField, sha } from './delegation.js';
import { wakePolicy, scheduledPreparation } from './wake.js';
import { once } from 'node:events';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { HTTPError, jsonBody, sendJson } from '../server/http.js';
import type { Options } from '../server/runtime.js';
import { authoritySettings, OwnerAuthority } from './authority.js';
import { checkRuntime, verifyFreshStore } from './install.js';
import { isAbsolute } from 'node:path';
import type { PersonalGate } from '../access/sessions.js';
import { loadConfig } from '../config.js';
import { auditSpriteEnvironment } from '../connectors/telemetry.js';
import { createApp } from '../server/app.js';
import { bindingSchema, openOwnerStore, validateFile } from './store.js';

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
  return service(openOwnerStore(config.HERSPACE_DB_PATH, binding), gate, config, env);
}
function service(
  db: DatabaseSync,
  gate: PersonalGate,
  config: Options['config'],
  env: NodeJS.ProcessEnv,
  internal?: Options['internal'],
) {
  try {
    const app = createApp({ db, gate, config, env, internal });
    if (gate instanceof OwnerAuthority)
      gate.connections.onChange = () =>
        app.events.emit({ type: 'consents_changed', profileId: 'owner' });
    return {
      server: app.server,
      close: async () => {
        try {
          if (gate instanceof OwnerAuthority) gate.close();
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

function startPersonal(env: NodeJS.ProcessEnv) {
  const { config, binding } = ownerConfiguration(env);
  validateFile(config.HERSPACE_DB_PATH);
  const keys = authoritySettings(env);
  const db = openOwnerStore(config.HERSPACE_DB_PATH, binding);
  let gate: OwnerAuthority;
  try {
    gate = new OwnerAuthority(db, binding, keys, new OwnerProviders(binding, config));
  } catch (error) {
    db.close();
    throw error;
  }
  return service(db, gate, config, env, async (req, res) => {
    if (req.method === 'GET' && req.url === '/internal/binding' && gate.active()) {
      await gate.control(req);
      const schema = db.prepare('PRAGMA user_version').get()?.user_version;
      return sendJson(res, {
        ...binding,
        private: true,
        schema,
        ready: true,
        connections: gate.connections.current,
      });
    }
    if (req.method === 'POST' && req.url === '/internal/audit-receipt' && gate.active()) {
      await gate.control(req);
      const proof = req.headers[delegationField];
      if (typeof proof !== 'string') throw new HTTPError(403, 'Receipt unavailable.');
      res.setHeader('x-herspace-response', sha(proof));
      const matched = matchEvent(db, await jsonBody(req));
      if (matched) gate.connections.onChange?.();
      return sendJson(res, { matched });
    }
    if (req.method === 'POST' && req.url === '/internal/connections' && gate.active()) {
      await gate.control(req);
      const proof = req.headers[delegationField];
      if (typeof proof !== 'string') throw new HTTPError(403, 'Assignment unavailable.');
      res.setHeader('x-herspace-response', sha(proof));
      const connections = await gate.connections.apply(await jsonBody(req), gate.active);
      return sendJson(res, { connections });
    }
    if (req.method === 'POST' && req.url === '/internal/revoke') {
      await gate.control(req);
      const { session } = z.strictObject({ session: z.uuid() }).parse(await jsonBody(req));
      gate.invalidate(session);
      return sendJson(res, { revoked: true });
    }
    if (
      req.method === 'GET' &&
      req.url === '/internal/ready' &&
      gate.active() &&
      req.headers.host === '127.0.0.1:' + config.PORT &&
      ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
      !Object.keys(req.headers).some((k) =>
        /^(?:origin|authorization|cookie|forwarded|via|x-|fly-|sec-fetch-site)/.test(k),
      )
    ) {
      const schema = db.prepare('PRAGMA user_version').get()?.user_version;
      return sendJson(res, { ...binding, private: true, schema, ready: true });
    }
    throw new HTTPError(404, 'Unknown route.');
  });
}
async function listen(config: Options['config']) {
  const app = startPersonal(process.env);
  try {
    app.server.listen(config.PORT, config.HERSPACE_BIND_HOST);
    await once(app.server, 'listening');
  } catch {
    await app.close();
    throw new StartupError('Could not start the personal listener.');
  }
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void app.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log('Personal service ready.');
}

if (import.meta.main && isMainThread) {
  try {
    const { config, binding } = ownerConfiguration(process.env);
    const action = process.argv[2];
    if (process.argv.length > 3) throw new StartupError('Unsupported personal service arguments.');
    if (action === '--provision' || action === '--check-service') {
      const authority = authoritySettings(process.env);
      const setup = verifyFreshStore(
        config,
        binding,
        action === '--provision',
        authority,
        wakePolicy(process.env, binding, authority),
      );
      const ready =
        action === '--check-service' && (await checkRuntime(config, binding, setup.schema));
      console.log(JSON.stringify({ ...setup, ready }));
    } else if (action === '--scheduled') {
      const keys = authoritySettings(process.env);
      scheduledPreparation(
        config.HERSPACE_DB_PATH,
        binding,
        keys,
        wakePolicy(process.env, binding, keys),
      );
    } else if (process.argv.length === 2) await listen(config);
    else throw new StartupError('Unsupported personal service command.');
  } catch (error) {
    console.error(
      error instanceof StartupError
        ? error.message
        : 'Unrecognized personal storage or account binding. Check the private volume and verification settings.',
    );
    process.exitCode = 1;
  }
}
