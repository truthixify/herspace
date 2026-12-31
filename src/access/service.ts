import { nativeRequest } from './native.js';
import { ExportLedger, operation } from './exports.js';
import { RemovalLedger, type Cleanup } from './removals.js';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  HTTPError,
  jsonBody,
  sendError,
  sendJson,
  serveWeb,
  setResponsePolicy,
} from '../server/http.js';
import { LocalEnvironments, Provisioning, type Environments } from './environments.js';
import { SampleSessions } from './sample.js';
import {
  AccessRegistry,
  challengeLifetime,
  digest,
  token,
  type Authority,
  type Device,
} from './sessions.js';

interface VerifiedIdentity {
  subject: string;
  verifiedAt: number;
}
export interface IdentityService {
  verify: (req: IncomingMessage, consume: boolean) => Promise<VerifiedIdentity | null>;
}

class FictionalIdentity implements IdentityService {
  private challenges = new Map<string, VerifiedIdentity>();
  constructor(private clock: () => Date) {}
  issue(persona: 'iris' | 'june') {
    const now = this.clock().getTime();
    for (const [key, value] of this.challenges)
      if (value.verifiedAt + challengeLifetime <= now) this.challenges.delete(key);
    if (this.challenges.size >= 256) throw new HTTPError(429, 'Wait before verifying again.');
    const proof = token();
    this.challenges.set(digest(proof), { subject: 'local:' + persona, verifiedAt: now });
    return proof;
  }
  async verify(req: IncomingMessage, consume: boolean) {
    const proof = req.headers['x-herspace-verification'];
    if (typeof proof !== 'string') return null;
    const key = digest(proof);
    const identity = this.challenges.get(key);
    if (consume) this.challenges.delete(key);
    return identity ?? null;
  }
}

interface Options {
  directory: string;
  clock?: () => Date;
  capacity?: number;
  sampleOnly?: boolean;
  webRoot?: string;
  identity?: IdentityService;
  cleanup?: Cleanup;
  environments?: Environments;
  scheduler?: (req: IncomingMessage) => Promise<string | null>;
}

const requireIdentity = () => new HTTPError(401, 'Verify your identity to continue.');
const loopback = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
const label = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[\p{L}\p{N} .()'’_-]+$/u);

export function createLocalAccess(options: Options) {
  const {
    directory,
    capacity = 16,
    clock = () => new Date(),
    sampleOnly = false,
    webRoot = resolve('dist/development/www'),
  } = options;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const registry = new AccessRegistry(join(directory, 'access.db'), clock);
  const exports = new ExportLedger(registry);
  const cleanup: Cleanup = (request) =>
    options.cleanup
      ? options.cleanup(request)
      : environments.cleanup
        ? environments.cleanup(request)
        : Promise.resolve('blocked');
  const removals = new RemovalLedger(registry, cleanup);
  const environments: Environments =
    options.environments ?? new LocalEnvironments(join(directory, 'spaces'), clock, removals);
  const erasing = new Map<string, Promise<void>>();
  function erase(environment: string, id: string) {
    const previous = erasing.get(environment);
    if (previous) return previous;
    const task = Promise.resolve()
      .then(async () => {
        try {
          if (!environments.eraseActive) throw new Error('Storage recovery unavailable.');
          await environments.eraseActive(environment);
          removals.active(environment, id, true);
        } catch {
          removals.active(environment, id, false);
        }
      })
      .finally(() => erasing.delete(environment));
    erasing.set(environment, task);
    return task;
  }
  const recovered = Promise.all(
    removals.closed().map(({ environment, id }) => erase(environment, id)),
  );
  const provisioning = new Provisioning(environments, (environment, status) =>
    registry.transition(environment, status),
  );
  const identity = options.identity ?? new FictionalIdentity(clock);
  const samples = new SampleSessions(clock);
  const prune = setInterval(() => {
    samples.prune();
    exports.expire();
  }, 60000);
  prune.unref();

  async function verified(req: IncomingMessage, consume = false) {
    const proof = await identity.verify(req, consume);
    if (
      !proof ||
      !proof.subject ||
      !Number.isSafeInteger(proof.verifiedAt) ||
      proof.verifiedAt > registry.now ||
      proof.verifiedAt + challengeLifetime <= registry.now
    )
      throw requireIdentity();
    return digest(proof.subject);
  }

  function grantFor(req: IncomingMessage, device: Device): Authority {
    const check = () => {
      const current = registry.credentials(req);
      if (device.id !== current.id || current.environment !== device.environment)
        throw requireIdentity();
    };
    return {
      device,
      environment: device.environment,
      check,
      reverify: async () => {
        const subject = await verified(req, true);
        check();
        if (registry.lookup(subject)?.environment !== device.environment) throw requireIdentity();
      },
      watch: (res) => registry.watch(device, res),
    };
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    setResponsePolicy(res);
    await recovered;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const key = req.method + ' ' + path;
    const host = req.headers.host ?? '';
    const origin = req.headers.origin;
    if (
      !loopback.test(host) ||
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
    )
      throw new HTTPError(403, 'Local preview only.');
    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD')
        throw new HTTPError(405, 'Unsupported method.');
      return serveWeb(webRoot, path, res, req.method === 'HEAD');
    }
    const native = nativeRequest(req, res);
    if (res.writableEnded) return;
    if (
      !native &&
      (req.headers['sec-fetch-site'] === 'cross-site' ||
        (origin && origin !== 'http://' + host && origin !== 'https://' + host))
    )
      throw new HTTPError(403, 'Same-origin requests only.');
    if (key === 'GET /api/health') return sendJson(res, { ok: true, mode: 'preview' });
    if (!sampleOnly && !native && key === 'POST /api/cron/tick') {
      const environment = await options.scheduler?.(req);
      if (
        !environment ||
        !registry.db
          .prepare("SELECT 1 FROM bindings WHERE environment=? AND status='ready'")
          .get(environment)
      )
        throw new HTTPError(403, 'Scheduler authorization required.');
      return environments.forward(environment, req, res, 'scheduler');
    }
    if (
      req.method !== 'GET' &&
      (req.headers['x-herspace-request'] !== '1' || (!origin && !req.headers.authorization))
    )
      throw new HTTPError(403, 'Restart this request inside HerSpace.');
    const surface = sampleOnly ? 'sample' : 'managed';
    let active: Device | undefined;
    if (!sampleOnly) {
      try {
        active = registry.credentials(req);
        if ((active.channel === 'native') !== native)
          throw new HTTPError(403, 'Use the original paired device.');
      } catch (error) {
        if (!(error instanceof HTTPError && error.status === 401)) throw error;
        if (native && registry.expiredPhone(req)) res.setHeader('X-HerSpace-Session', 'expired');
      }
    }
    if (key === 'GET /api/session') {
      return sendJson(res, {
        surface,
        synthetic: true,
        sample: samples.active(req),
        ...(active ? registry.info(active) : { authenticated: false }),
      });
    }
    if (path.startsWith('/api/sample/')) {
      if (active) throw new HTTPError(409, 'Sign out before opening a sample.');
      return samples.handle(req, res, path);
    }
    if (sampleOnly) throw new HTTPError(403, 'Only prepared sample actions are available.');
    if (samples.active(req)) throw new HTTPError(409, 'Exit the sample before continuing.');
    if (key === 'POST /api/identity/preview' && identity instanceof FictionalIdentity) {
      const { persona } = z
        .strictObject({ persona: z.enum(['iris', 'june']) })
        .parse(await jsonBody(req));
      return sendJson(res, { proof: identity.issue(persona), synthetic: true });
    }
    if (key === 'POST /api/account/start' || key === 'GET /api/account/status') {
      const subject = await verified(req);
      if (active && registry.lookup(subject)?.environment !== active.environment)
        throw new HTTPError(
          409,
          'A different account is already open in this browser. Sign out first.',
        );
      if (req.method === 'POST') {
        const { reconnect } = z
          .strictObject({ reconnect: z.boolean().optional() })
          .parse(await jsonBody(req));
        const entry = reconnect ? registry.lookup(subject) : registry.reserve(subject, capacity);
        if (!entry)
          throw new HTTPError(
            404,
            'No private space was found. Choose Start privately to create one.',
          );
        await provisioning.start(entry);
      }
      const entry = registry.lookup(subject);
      if (!entry) throw new HTTPError(404, 'No setup is in progress.');
      return sendJson(res, {
        status: entry.status,
        reference: entry.reference,
        ...(entry.status === 'ready' && req.method === 'POST'
          ? { pairingToken: registry.pairing(entry) }
          : {}),
      });
    }
    if (key === 'POST /api/devices/pair') {
      if (active) throw new HTTPError(409, 'Sign out before pairing another account.');
      const body = z
        .strictObject({ pairingToken: z.string().length(43), name: label })
        .parse(await jsonBody(req));
      const subject = await verified(req, true);
      const recovery = req.headers['x-herspace-scope'];
      if (native && recovery !== undefined && registry.lookup(subject)?.environment !== recovery)
        throw new HTTPError(409, 'Reconnect the original account to recover protected entries.');
      const grant = registry.pair(subject, body.pairingToken, body.name, native ? 'native' : 'web');
      return sendJson(res, registry.deliver(res, grant));
    }

    const receiptPath = path.match(/^\/api\/removals\/([a-f0-9-]+)(\/retry)?$/);
    if (receiptPath && (receiptPath[2] ? req.method === 'POST' : req.method === 'GET')) {
      const reference = receiptPath[1]!;
      const retry = !!receiptPath[2];
      if (retry) z.strictObject({ confirm: z.literal(true) }).parse(await jsonBody(req));
      const subject = await verified(req, true);
      const entry = registry.lookup(subject);
      if (!entry || (active && active.environment !== entry.environment)) throw requireIdentity();
      const receipt = removals.receipt(entry.environment, reference);
      const id = receipt.id;
      if (!retry) return sendJson(res, receipt);
      if (receipt.active === 'blocked' && removals.closed().some((r) => r.id === id))
        await erase(entry.environment, id);
      return sendJson(res, await removals.deliver(entry.environment, id, true));
    }
    if (key === 'POST /api/account/closure') {
      const { operationId, cleanup: allow } = z
        .strictObject({
          operationId: operation,
          confirm: z.literal(true),
          cleanup: z.boolean().default(false),
        })
        .parse(await jsonBody(req));
      if (req.headers['idempotency-key'] !== operationId)
        throw new HTTPError(422, 'Keep the same operation ID to check closure.');
      const entry = registry.lookup(await verified(req, true));
      if (!entry || (active && active.environment !== entry.environment)) throw requireIdentity();
      const { environment } = entry;
      const previous = removals.prior(environment, 'closure', operationId, allow);
      if (previous) return sendJson(res, previous);
      if (!active || req.headers['x-herspace-scope'] !== environment) throw requireIdentity();
      grantFor(req, active).check();
      const ids = environments.shared?.(environment) ?? [];
      const id = removals.closure(environment, operationId, allow, ids);
      if (!native) registry.clearCookie(res);
      await erase(environment, id);
      return sendJson(res, await removals.deliver(environment, id));
    }
    if (!active) throw requireIdentity();
    const device = active;
    if (req.headers['x-herspace-device'] && req.headers['x-herspace-device'] !== device.id)
      throw new HTTPError(401, 'This device session changed. Reopen the app.');
    if (
      (req.method !== 'GET' || req.headers['x-herspace-scope']) &&
      req.headers['x-herspace-scope'] !== device.environment
    )
      throw new HTTPError(409, 'Your active space changed. Reopen the app.');
    registry.touch(device);
    const authority = grantFor(req, device);
    if (key === 'GET /api/exports') return sendJson(res, { copies: exports.copies(authority) });
    if (key === 'GET /api/exports/available')
      return sendJson(res, { tickets: exports.available(authority) });
    if (key === 'POST /api/exports') {
      const body = await jsonBody(req);
      await authority.reverify();
      if (!environments.exportFile) throw new HTTPError(503, 'Export is unavailable.');
      const key = req.headers['idempotency-key'];
      return sendJson(
        res,
        exports.start(authority, body, typeof key === 'string' ? key : undefined),
      );
    }
    const download = path.match(/^\/api\/exports\/([a-f0-9-]+)(\/download)?$/);
    if (download && req.method === 'GET') {
      if (!download[2]) return sendJson(res, exports.status(authority, download[1]!));
      if (
        req.headers['x-herspace-request'] !== '1' ||
        req.headers['x-herspace-scope'] !== device.environment
      )
        throw new HTTPError(403, 'Download from this paired device.');
      if (!environments.exportFile) throw new HTTPError(503, 'Export is unavailable.');
      return exports.download(authority, download[1]!, res, (format) =>
        environments.exportFile!(device.environment, format),
      );
    }
    if (key === 'POST /api/removals') {
      const { operationId } = z
        .strictObject({
          operationId: operation,
          confirm: z.literal(true),
          destination: z.literal('memory'),
        })
        .parse(await jsonBody(req));
      if (req.headers['idempotency-key'] !== operationId)
        throw new HTTPError(422, 'Retry with the same cleanup ID.');
      await authority.reverify();
      const previous = removals.prior(device.environment, 'memory', operationId, true);
      if (previous) return sendJson(res, previous);
      if (!environments.removeDerivatives)
        throw new HTTPError(503, 'Removal status is unavailable.');
      const id = environments.removeDerivatives(device.environment, operationId);
      return sendJson(res, await removals.deliver(device.environment, id));
    }
    if (key === 'GET /api/devices') return sendJson(res, { devices: registry.list(device) });
    if (key === 'POST /api/session/logout') {
      if (native) {
        const { changeEndpoint } = z
          .strictObject({ changeEndpoint: z.literal(true).optional() })
          .parse(await jsonBody(req));
        if (changeEndpoint) await authority.reverify();
      }
      registry.revoke(device.environment, device.id);
      environments.revokeSchedule?.(device.environment, device.id);
      if (!native) registry.clearCookie(res);
      return sendJson(res, { signedOut: true });
    }
    if (key === 'POST /api/session/refresh')
      return sendJson(res, registry.deliver(res, registry.refresh(device)));
    const remove = path.match(/^\/api\/devices\/([a-f0-9-]+)$/);
    if (req.method === 'DELETE' && remove) {
      await authority.reverify();
      registry.revoke(device.environment, remove[1]!);
      environments.revokeSchedule?.(device.environment, remove[1]!);
      if (!native && remove[1] === device.id) registry.clearCookie(res);
      return sendJson(res, { revoked: true });
    }
    await environments.forward(device.environment, req, res, authority);
  }
  const server = createServer((req, res) => {
    void route(req, res).catch((error) => sendError(res, error));
  });
  async function close() {
    clearInterval(prune);
    const stopped = server.listening
      ? new Promise<void>((done) => server.close(() => done()))
      : Promise.resolve();
    await recovered;
    await Promise.all(erasing.values());
    await removals.drain();
    await environments.close();
    await stopped;
    samples.close();
    registry.close();
  }
  return { server, close };
}
