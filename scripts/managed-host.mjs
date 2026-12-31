import { fork } from 'node:child_process';
import { mkdirSync, chownSync, chmodSync, lstatSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { z } from 'zod';

const role = process.argv[2];
const env = process.env;
const origin = role === 'links' ? env.HERSPACE_LINK_ORIGIN : env.HERSPACE_ACCESS_ORIGIN;
if (
  !['links', 'access'].includes(role) ||
  !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/.test(origin) ||
  new URL(origin).origin !== origin
)
  throw new Error('Configure one trusted HTTPS host.');
if (role === 'access' && env.HERSPACE_IOS_AUTH_SESSION && !env.HERSPACE_HOST_UNTIL)
  throw new Error('Apple authentication sessions require a time-limited host.');
const readDeadline = (value) =>
  z.iso.datetime().safeParse(value).success ? Date.parse(value) : NaN;
const end =
  env.HERSPACE_HOST_UNTIL === undefined ? undefined : readDeadline(env.HERSPACE_HOST_UNTIL);
let deadlineAt = end;
const expired = () => deadlineAt !== undefined && Date.now() >= deadlineAt;
if (end !== undefined && !Number.isFinite(end)) throw new Error('Invalid hosting deadline.');
// An expired host must stay stopped under a restart-on-failure policy.
if (expired()) process.exit(0);
if (role === 'access' && end !== undefined) {
  if (
    !env.HERSPACE_RESTRICTED_MEMBER ||
    (env.HERSPACE_PILOT_CAPACITY !== undefined && !/^[01]$/.test(env.HERSPACE_PILOT_CAPACITY))
  )
    throw new Error('A time-limited host requires one approved member.');
  if (
    (env.HERSPACE_PILOT_CAPACITY !== undefined || env.HERSPACE_PILOT_END !== undefined) &&
    !(readDeadline(env.HERSPACE_PILOT_END) < end)
  )
    throw new Error('The service term must end before the hosting deadline.');
}
let monthly = env.HERSPACE_SPRITE_MONTHLY_CENTS;
if (env.HERSPACE_BOOT_LIMIT !== undefined || env.HERSPACE_MONTHLY_ALLOWANCE !== undefined) {
  if (!end || !env.HERSPACE_BOOT_LIMIT || (role === 'access') !== !!env.HERSPACE_MONTHLY_ALLOWANCE)
    throw new Error('Incomplete private hosting allowance.');
  const now = new Date();
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  deadlineAt = Math.min(end, nextMonth, Date.now() + 295000);
  process.umask(0o077);
  const { reserveStart, checkMonth } = await import('./managed-budget.mjs');
  const path = role === 'access' ? '/data/hosting.sqlite' : '/home/node/hosting.sqlite';
  if (!reserveStart(path, env.HERSPACE_BOOT_LIMIT, end)) process.exit(0);
  if (role === 'access') {
    const allowed = await checkMonth(env).catch(() => false);
    if (!allowed || expired()) process.exit(0);
    monthly = String(allowed);
  }
}
const clients = new Map();
const children = new Set();
const permitted = (req) => {
  if (
    closing ||
    expired() ||
    req.headers.host !== new URL(origin).host ||
    req.headers['x-forwarded-proto'] !== 'https' ||
    !req.url?.startsWith('/') ||
    req.url.startsWith('//')
  )
    return false;
  if (!req.url.startsWith('/api/identity/start')) return true;
  const address = req.headers['fly-client-ip'] || req.socket.remoteAddress;
  const now = Date.now();
  if (clients.size >= 2048) {
    for (const [key, v] of clients) if (v.until <= now) clients.delete(key);
    if (clients.size >= 2048 && !clients.has(address)) return false;
  }
  const rate = clients.get(address);
  if (!rate || rate.until <= now) {
    clients.set(address, { until: now + 60000, count: 1 });
    return true;
  }
  return ++rate.count <= 30;
};
const unavailable = (res, code = 503) => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(code, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end();
};
const host = createServer();
host.on('clientError', (_e, socket) => socket.destroy());
let closing = false;
function stop(result = 0) {
  if (closing) return;
  closing = true;
  process.exitCode = result;
  if (host.listening) {
    host.close();
    host.closeAllConnections();
  }
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
  }, 8000).unref();
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop());
if (end !== undefined)
  setInterval(() => {
    if (expired()) stop();
  }, 1000).unref();
function start(file, variables, args = []) {
  const child = fork(file, args, {
    env: { NODE_ENV: 'production', PATH: env.PATH, ...variables },
    uid: 1000,
    gid: 1000,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  children.add(child);
  child.on('error', () => stop(1));
  child.on('exit', () => {
    children.delete(child);
    if (!closing) stop(1);
  });
  return child;
}
const selected = (keys) =>
  Object.fromEntries(keys.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
const declarations = selected([
  'HERSPACE_LINK_ORIGIN',
  'HERSPACE_APPLE_APP_PREFIX',
  'HERSPACE_ANDROID_CERTIFICATES',
]);
if (role === 'links') {
  if (
    Object.keys(env).some(
      (k) =>
        k.startsWith('WORKOS_') ||
        k.startsWith('SPRITES_') ||
        (k.startsWith('HERSPACE_') &&
          ![...Object.keys(declarations), 'HERSPACE_HOST_UNTIL', 'HERSPACE_BOOT_LIMIT'].includes(
            k,
          )),
    )
  )
    throw new Error('The return service cannot hold account settings.');
  if (
    !(declarations.HERSPACE_APPLE_APP_PREFIX || declarations.HERSPACE_ANDROID_CERTIFICATES) ||
    (declarations.HERSPACE_APPLE_APP_PREFIX &&
      !/^[A-Z0-9]{10}$/.test(declarations.HERSPACE_APPLE_APP_PREFIX)) ||
    (declarations.HERSPACE_ANDROID_CERTIFICATES &&
      !declarations.HERSPACE_ANDROID_CERTIFICATES.split(',').every((pin) =>
        /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(pin),
      ))
  )
    throw new Error('Check the approved mobile application identifiers.');
  if (declarations.HERSPACE_ANDROID_CERTIFICATES)
    declarations.HERSPACE_ANDROID_CERTIFICATES =
      declarations.HERSPACE_ANDROID_CERTIFICATES.split(',');
  const { associations } = await import('../dist/release/access/server.js');
  host.on('request', (req, res) => {
    if (req.method !== 'GET' || !permitted(req)) return unavailable(res, 404);
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      associations(declarations, req.url, res);
    } catch {
      unavailable(res, 404);
    }
  });
  if (!closing && !expired()) host.listen(8080, '0.0.0.0');
} else {
  const dir = '/data/registry';
  process.umask(0o077);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('Use a dedicated registry.');
  chownSync(dir, 1000, 1000);
  chmodSync(dir, 0o700);
  const common = {
    HERSPACE_ACCESS_DB_PATH: dir + '/access.sqlite',
    ...selected([
      'HERSPACE_SPRITES_ORG',
      'HERSPACE_OWNER_IMAGE',
      'HERSPACE_OWNER_UPDATE',
      'HERSPACE_SCHEDULER_PUBLIC_KEY',
      'HERSPACE_INTAKE_FILE',
      'HERSPACE_INTAKE_SHA256',
      'HERSPACE_INTAKE_LOCALE',
    ]),
  };
  const access = {
    ...declarations,
    ...common,
    PORT: '8081',
    ...selected([
      'HERSPACE_ACCESS_ORIGIN',
      'HERSPACE_OFFLINE_MINUTES',
      'HERSPACE_DOWNLOAD_MANIFEST_SHA256',
      'HERSPACE_ACCESS_SECRET',
      'HERSPACE_AUTHORITY_PRIVATE_KEY',
      'SPRITES_ROUTE_TOKEN',
      'HERSPACE_PILOT_START',
      'HERSPACE_PILOT_END',
      'HERSPACE_PILOT_REVISION',
      'HERSPACE_PILOT_SUPPORT',
      'HERSPACE_OWNER_RESERVE_CENTS',
      'HERSPACE_PILOT_CAPACITY',
      'HERSPACE_PILOT_BUDGET_CENTS',
      'HERSPACE_RESTRICTED_MEMBER',
      'HERSPACE_STAGING_MEMBERS',
      'HERSPACE_HOST_UNTIL',
      'HERSPACE_IOS_AUTH_SESSION',
      'WORKOS_API_KEY',
      'WORKOS_ORG_ID',
      'WORKOS_CLIENT_ID',
      'WORKOS_ISSUER',
    ]),
  };
  const worker = {
    ...common,
    ...selected([
      'SPRITES_PROVISION_TOKEN',
      'HERSPACE_IMAGE_AUTH',
      'HERSPACE_AUTHORITY_PUBLIC_KEY',
      'HERSPACE_SPRITE_MONTHLY_CENTS',
      'HERSPACE_QUALIFICATION_REFERENCE',
    ]),
  };
  if (monthly !== undefined) worker.HERSPACE_SPRITE_MONTHLY_CENTS = monthly;
  const manifest = env.HERSPACE_PROCESSOR_MANIFEST;
  if (manifest !== undefined && !/^\/data\/registry\/[a-zA-Z0-9_-]{1,64}\.json$/.test(manifest))
    throw new Error('Use a private processor manifest inside the registry.');
  const reader = env.SPRITES_INVENTORY_TOKEN;
  if (
    reader !== undefined &&
    (!manifest ||
      !/^\S+$/.test(reader) ||
      Object.values(access).includes(reader) ||
      Object.values(worker).includes(reader))
  )
    throw new Error('Use a separate read-only credential with a private processor manifest.');
  if (
    (access.HERSPACE_PILOT_CAPACITY || manifest) &&
    (!worker.SPRITES_PROVISION_TOKEN ||
      worker.SPRITES_PROVISION_TOKEN === access.SPRITES_ROUTE_TOKEN)
  )
    throw new Error('Use distinct private worker credentials.');
  const broker = start('dist/release/access/server.js', access);
  const deadline = setTimeout(() => stop(1), 30000);
  broker.once('message', (event) => {
    if (event !== 'ready' || closing) return;
    clearTimeout(deadline);
    if (expired()) return stop();
    if (worker.SPRITES_PROVISION_TOKEN) start('dist/release/provisioner/worker.js', worker);
    if (manifest) {
      const inventory = {
        HERSPACE_ACCESS_DB_PATH: common.HERSPACE_ACCESS_DB_PATH,
        HERSPACE_SPRITES_ORG: common.HERSPACE_SPRITES_ORG,
        HERSPACE_OWNER_IMAGE: common.HERSPACE_OWNER_IMAGE,
        HERSPACE_OWNER_UPDATE: common.HERSPACE_OWNER_UPDATE,
        HERSPACE_SCHEDULER_PUBLIC_KEY: common.HERSPACE_SCHEDULER_PUBLIC_KEY,
        HERSPACE_AUTHORITY_PUBLIC_KEY: worker.HERSPACE_AUTHORITY_PUBLIC_KEY,
        ...(reader === undefined
          ? { SPRITES_PROVISION_TOKEN: worker.SPRITES_PROVISION_TOKEN }
          : { SPRITES_INVENTORY_TOKEN: reader }),
        HERSPACE_PROCESSOR_MANIFEST: manifest,
      };
      start('dist/release/provisioner/worker.js', inventory, ['--watch-connections']);
    }
    host.listen(8080, '0.0.0.0');
  });
  broker.once('exit', () => clearTimeout(deadline));
  host.on('request', (req, res) => {
    if (!permitted(req)) return unavailable(res, 403);
    if (end !== undefined && req.url === '/' && req.method === 'GET') {
      res.writeHead(303, { Location: '/app', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    const headers = { ...req.headers, host: new URL(origin).host, 'x-forwarded-proto': 'https' };
    for (const key of [
      'proxy-authorization',
      'proxy-connection',
      'upgrade',
      'te',
      'trailer',
      'keep-alive',
      'connection',
      'forwarded',
      'x-forwarded-host',
      'x-forwarded-for',
      'fly-client-ip',
      'fly-region',
    ])
      delete headers[key];
    const relay = request(
      { hostname: '127.0.0.1', port: 8081, method: req.method, path: req.url, headers },
      (reply) => {
        if (res.destroyed) {
          reply.destroy();
          return;
        }
        res.writeHead(reply.statusCode, reply.headers);
        reply.on('error', () => res.destroy());
        reply.pipe(res);
      },
    );
    req.on('error', () => relay.destroy());
    res.on('close', () => relay.destroy());
    relay.on('error', () => unavailable(res));
    req.pipe(relay);
  });
}
