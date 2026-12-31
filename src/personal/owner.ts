import { forgetObservations } from '../qualification/activity.js';
import { inspectOwner } from './inspection.js';
import { usageFor } from './meters.js';
import { expireArchives } from './archive.js';
import { maintenance, operations } from './maintenance.js';
import { volumeLease } from './volume.js';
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
import { basename, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { applicationDigest, applicationPin, ownerProgram } from './bundle.js';
import type { PersonalGate } from '../access/sessions.js';
import { loadConfig } from '../config.js';
import { auditSpriteEnvironment } from '../connectors/telemetry.js';
import { createApp } from '../server/app.js';
import { bindingSchema, openOwnerStore, validateFile } from './store.js';

class StartupError extends Error {}

function verifyApplication(pin: string | undefined, environment: string) {
  const path = fileURLToPath(import.meta.url);
  if (pin === undefined && !basename(path).startsWith('owner-')) return;
  const parsed = applicationPin.safeParse(pin);
  const reject = () =>
    new StartupError('Check the pinned personal application and its assignment.');
  if (!parsed.success || path !== ownerProgram(parsed.data, environment)) throw reject();
  const digest = applicationDigest(parsed.data, environment);
  if (!digest || process.getuid?.() === 0) throw reject();
  const directory = lstatSync(dirname(path));
  const file = lstatSync(path);
  if (
    !directory.isDirectory() ||
    !file.isFile() ||
    [directory, file].some((entry) => entry.uid !== 0 || (entry.mode & 0o022) !== 0) ||
    createHash('sha256').update(readFileSync(path)).digest('hex') !== digest
  )
    throw reject();
  return digest;
}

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
  const update = verifyApplication(env.HERSPACE_OWNER_UPDATE, binding.data.environment);
  return { config, binding: binding.data, update };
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
  validateFile(config.HERSPACE_DB_PATH);
  const release = volumeLease(config.HERSPACE_DB_PATH, false);
  try {
    return service(openOwnerStore(config.HERSPACE_DB_PATH, binding), gate, config, env, release);
  } catch (error) {
    release();
    throw error;
  }
}
function service(
  db: DatabaseSync,
  gate: PersonalGate,
  config: Options['config'],
  env: NodeJS.ProcessEnv,
  release: () => void,
  internal?: Options['internal'],
) {
  try {
    const app = createApp({ db, gate, config, env, internal });
    const expiry = setInterval(() => {
      try {
        expireArchives(db, config.HERSPACE_DB_PATH);
        forgetObservations(db, true);
      } catch {
        console.error('Verify local recovery copy removal.');
      }
    }, 60000).unref();
    if (gate instanceof OwnerAuthority)
      gate.connections.onChange = () =>
        app.events.emit({ type: 'consents_changed', profileId: 'owner' });
    return {
      server: app.server,
      close: async () => {
        clearInterval(expiry);
        try {
          if (gate instanceof OwnerAuthority) gate.close();
          await app.close();
        } finally {
          try {
            db.close();
          } finally {
            release();
          }
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function startPersonal(env: NodeJS.ProcessEnv) {
  const settings = ownerConfiguration(env);
  validateFile(settings.config.HERSPACE_DB_PATH);
  const release = volumeLease(settings.config.HERSPACE_DB_PATH, false);
  try {
    return startLocked(env, settings, release);
  } catch (error) {
    release();
    throw error;
  }
}
function startLocked(
  env: NodeJS.ProcessEnv,
  { config, binding, update }: ReturnType<typeof ownerConfiguration>,
  release: () => void,
) {
  const keys = authoritySettings(env);
  const db = openOwnerStore(config.HERSPACE_DB_PATH, binding);
  let gate: OwnerAuthority;
  try {
    gate = new OwnerAuthority(db, binding, keys, new OwnerProviders(binding, config));
  } catch (error) {
    db.close();
    throw error;
  }
  return service(db, gate, config, env, release, async (req, res, consent) => {
    if (
      req.url === '/internal/qualification' &&
      (req.method === 'GET' || req.method === 'POST') &&
      gate.active()
    ) {
      await gate.control(req);
      const proof = req.headers[delegationField];
      if (typeof proof !== 'string') throw new HTTPError(403, 'Assignment unavailable.');
      const change = req.method === 'POST' ? await jsonBody(req) : undefined;
      const report = inspectOwner(
        db,
        binding,
        config,
        env,
        gate,
        consent,
        req.headers['idempotency-key'],
        change,
      );
      res.setHeader('x-herspace-response', sha(proof));
      return sendJson(res, report);
    }
    if (req.method === 'GET' && req.url === '/internal/binding' && gate.active()) {
      await gate.control(req);
      const schema = db.prepare('PRAGMA user_version').get()?.user_version;
      const proof = req.headers[delegationField];
      if (typeof proof !== 'string') throw new HTTPError(403, 'Assignment unavailable.');
      res.setHeader('x-herspace-response', sha(proof));
      return sendJson(res, {
        protections: db
          .prepare('SELECT generation,revision FROM rights.protection_identity WHERE id=1')
          .get(),
        ...binding,
        private: true,
        schema,
        update,
        ready: true,
        connections: gate.connections.current,
      });
    }
    if (req.method === 'POST' && req.url === '/internal/hold') {
      await gate.control(req);
      const proof = req.headers[delegationField];
      if (typeof proof !== 'string') throw new HTTPError(403, 'Assignment unavailable.');
      res.setHeader('x-herspace-response', sha(proof));
      return sendJson(res, gate.pause(await jsonBody(req)));
    }
    if (req.method === 'POST' && req.url === '/internal/usage' && gate.active()) {
      await gate.control(req);
      const proof = req.headers[delegationField];
      if (typeof proof !== 'string') throw new HTTPError(403, 'Measurement unavailable.');
      res.setHeader('x-herspace-response', sha(proof));
      return sendJson(res, usageFor(db, await jsonBody(req)));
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
      return sendJson(res, { ...binding, private: true, schema, update, ready: true });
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
    const { config, binding, update } = ownerConfiguration(process.env);
    const action = process.argv[2];
    if (!action) await listen(config);
    else {
      if (![...operations, '--provision', '--check-service', '--scheduled'].includes(action))
        throw new StartupError('Unsupported personal service command.');
      const path = config.HERSPACE_DB_PATH;
      const keys = authoritySettings(process.env);
      const release = volumeLease(
        path,
        [
          '--renew-service',
          '--protect-store',
          '--recover',
          '--discard-interrupted',
          '--remove-backup',
          '--expire-backups',
        ].includes(action),
      );
      try {
        if (operations.includes(action)) {
          const output = maintenance(
            process.argv.slice(2),
            path,
            binding,
            keys,
            wakePolicy(process.env, binding, keys),
          );
          if (output) console.log(JSON.stringify(output));
        } else if (process.argv.length > 3)
          throw new StartupError('Unsupported personal service arguments.');
        else if (action === '--provision' || action === '--check-service') {
          const setup = verifyFreshStore(
            config,
            binding,
            action === '--provision',
            keys,
            wakePolicy(process.env, binding, keys),
          );
          const ready =
            action === '--check-service' &&
            (await checkRuntime(config, binding, setup.schema, update));
          console.log(JSON.stringify({ ...setup, update, ready }));
        } else if (action === '--scheduled') {
          scheduledPreparation(
            config.HERSPACE_DB_PATH,
            binding,
            keys,
            wakePolicy(process.env, binding, keys),
          );
        } else throw new StartupError('Unsupported personal service command.');
      } finally {
        release();
      }
    }
  } catch (error) {
    console.error(
      error instanceof StartupError
        ? error.message
        : 'Unrecognized personal storage or account binding. Check the private volume and verification settings.',
    );
    process.exitCode = 1;
  }
}
