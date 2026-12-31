import { serveDownload, type ChannelPolicy } from '../server/downloads.js';
import { webRevision } from '../server/web-revision.js';
import { deliverHold } from './holds.js';
import { measure } from './measure.js';
import { manageDelivery } from './delivery.js';
import { createDeliveryTables, pruneDelivery } from '../push/registry.js';
import { boxRoute } from './box.js';
import { receiveAudit } from './audit-stream.js';
import { ManagedRights } from './rights.js';
import { managedSession } from './capabilities.js';
import { DeviceSessions } from './devices.js';
import { DeviceAccess } from './authorization.js';
import { PersonalRoutes, personalRoute } from './routing.js';
import { AllocationLedger } from '../provisioning/ledger.js';
import { accountRoute } from './allocation.js';
import { createServer, type IncomingMessage } from 'node:http';
import { resolve } from 'node:path';
import { HTTPError, sendError, sendJson, serveWeb, setResponsePolicy } from '../server/http.js';
import { nativeRequest } from '../access/native.js';
import { openRegistry } from './registry.js';
import { managedSettings, type Settings } from './settings.js';
import { authKit, type HostedIdentity } from './authkit.js';
import { Attempts, type Client } from './attempts.js';
import { associations, canSignIn, identityRoute } from './identity.js';

export { associations } from './identity.js';

function checkedUrl(req: IncomingMessage, c: Settings) {
  const target = req.url ?? '';
  const host = req.headers.host;
  const origin = 'https://' + host;
  if (
    !host ||
    req.headers['x-forwarded-proto'] !== 'https' ||
    (origin !== c.HERSPACE_ACCESS_ORIGIN && origin !== c.HERSPACE_LINK_ORIGIN) ||
    !target.startsWith('/') ||
    target.startsWith('//') ||
    target.includes('\\') ||
    target.includes('#') ||
    target.length > 8192
  )
    throw new HTTPError(403, 'Use the verified HerSpace address.');
  const url = new URL(target, origin);
  if (url.origin !== origin || url.pathname !== target.split('?')[0])
    throw new HTTPError(400, 'Request unavailable.');
  return url;
}
export function managedServer(c: Settings, provider: HostedIdentity = authKit(c)) {
  const downloads: ChannelPolicy = {
    manifestSha256: c.HERSPACE_DOWNLOAD_MANIFEST_SHA256,
    origin: c.HERSPACE_ACCESS_ORIGIN,
    linkOrigin: c.HERSPACE_LINK_ORIGIN,
    appleTeam: c.HERSPACE_APPLE_APP_PREFIX,
    androidCertificates: c.HERSPACE_ANDROID_CERTIFICATES,
  };
  if (downloads.manifestSha256) downloads.webSha256 = webRevision(resolve('www/dist'));
  const db = openRegistry(c.HERSPACE_ACCESS_DB_PATH);
  let ledger: AllocationLedger;
  let attempts: Attempts;
  let accounts: DeviceAccess;
  let sessions: DeviceSessions;
  let routes: PersonalRoutes;
  let rights: ManagedRights;
  try {
    attempts = new Attempts(db, c, provider);
    ledger = new AllocationLedger(db, c.offer, c.intake);
    accounts = new DeviceAccess(ledger, attempts, provider, c.routes);
    createDeliveryTables(db);
    routes = new PersonalRoutes(accounts);
    sessions = new DeviceSessions(accounts, routes);
    rights = new ManagedRights(accounts, sessions, routes);
  } catch (error) {
    db.close();
    throw error;
  }
  const prune = () => {
    attempts.expire();
    sessions.prune();
    pruneDelivery(db);
    if (c.routes)
      void deliverHold(ledger, c.routes).catch(() =>
        console.error('Service pause or recovery needs confirmation.'),
      );
    void rights.reconcile().catch(() => {
      console.error('Closure confirmation needs review.');
    });
    void sessions.revocations.flush().catch(() => {
      console.error('Session cancellation needs review.');
    });
  };
  const expiry = setInterval(prune, 30000).unref();
  prune();
  const server = createServer(async (req, res) => {
    setResponsePolicy(res);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    let client: Client = 'web';
    try {
      const url = checkedUrl(req, c);
      const { pathname: path } = url;
      if (url.origin === c.HERSPACE_LINK_ORIGIN) {
        if (req.method !== 'GET' || url.search) throw new HTTPError(404, 'Page unavailable.');
        return associations(c, path, res);
      }
      if (req.method === 'POST' && req.url === '/api/integrations/workos/audit')
        return sendJson(res, await receiveAudit(req, c, ledger));
      if (req.method === 'GET' && path === '/api/health' && !url.search)
        return sendJson(res, { ok: true, mode: 'live' });
      if (req.method === 'GET' && path === '/availability.json' && !url.search) {
        const offer = ledger.availability();
        const signIn = !!c.routes && canSignIn(c, 'web');
        return sendJson(res, {
          signIn,
          enrollment:
            !signIn || !offer?.open
              ? 'closed'
              : !offer.places
                ? 'full'
                : c.HERSPACE_RESTRICTED_MEMBER
                  ? 'invited'
                  : 'open',
          terms: offer && {
            from: offer.from,
            until: offer.until,
            support: offer.support,
            userCostCents: offer.userCostCents,
            revision: offer.revision,
          },
        });
      }
      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          throw new HTTPError(405, 'Page unavailable.');
        const personal =
          path === '/app' ||
          path === '/app/return' ||
          path === '/app/push.js' ||
          path === '/app/' ||
          path.startsWith('/assets/');
        if (
          !personal &&
          ![
            '/',
            '/how-it-works',
            '/privacy',
            '/download',
            '/petal.svg',
            '/manifest.webmanifest',
            '/icon-192.png',
            '/icon-512.png',
          ].includes(path) &&
          !['/site-assets/', '/fonts/', '/download/', '/images/'].some((p) => path.startsWith(p))
        )
          throw new HTTPError(404, 'Page unavailable.');
        if (path.startsWith('/download/'))
          return await serveDownload(
            resolve('artifacts/latest/public'),
            path,
            res,
            req.method === 'HEAD',
            downloads,
          );
        if (path === '/app/push.js') res.setHeader('Service-Worker-Allowed', '/app');
        return await serveWeb(
          resolve(personal ? 'www/dist' : 'dist/release/site'),
          path,
          res,
          req.method === 'HEAD',
        );
      }
      const native = nativeRequest(req, res);
      if (res.writableEnded) return;
      client = native ? (req.headers.origin === 'https://localhost' ? 'android' : 'ios') : 'web';
      if (
        req.headers['x-herspace-recovery'] !== undefined &&
        (client === 'web' ||
          url.search ||
          !['GET /api/session', 'GET /api/account/status', 'POST /api/devices/pair'].includes(
            req.method + ' ' + path,
          ))
      )
        throw new HTTPError(403, 'Check this device from the app.');
      const browser =
        req.method === 'GET' &&
        [
          '/api/identity/open',
          '/api/identity/callback',
          '/api/box/open',
          '/api/box/callback',
        ].includes(path);
      if (
        !browser &&
        !native &&
        (req.headers.authorization ||
          (req.headers.origin && req.headers.origin !== c.HERSPACE_ACCESS_ORIGIN) ||
          (req.method !== 'GET' && req.headers.origin !== c.HERSPACE_ACCESS_ORIGIN) ||
          req.headers['x-herspace-request'] !== '1' ||
          req.headers['sec-fetch-site'] === 'cross-site')
      )
        throw new HTTPError(403, 'Open HerSpace and try again.');
      if (path.startsWith('/api/box/')) return await boxRoute(c, accounts, req, res, url, client);
      if (path.startsWith('/api/identity/')) {
        const scoped =
          req.method === 'POST' &&
          (req.headers['x-herspace-device'] !== undefined ||
            req.headers['x-herspace-scope'] !== undefined);
        const current = scoped ? (await accounts.authorize(req, client)).current : undefined;
        return await identityRoute(c, attempts, req, res, url, client, current);
      }
      if (!url.search) {
        const key = req.method + ' ' + path;
        if (key === 'POST /api/account/closure')
          return sendJson(res, await rights.close(req, res, client));
        const receipt = path.match(/^\/api\/removals\/([a-f0-9-]{36})(\/retry)?$/);
        if (receipt && req.method === (receipt[2] ? 'POST' : 'GET'))
          return sendJson(res, await rights.lookup(req, client, receipt[1]!, !!receipt[2]));
        if (key === 'POST /api/devices/pair')
          return sendJson(res, await sessions.pair(req, res, client));
        if (key === 'GET /api/devices')
          return sendJson(res, sessions.list(await accounts.authorize(req, client)));
        if (key === 'POST /api/session/refresh')
          return sendJson(res, await sessions.refresh(req, res, client));
        if (key === 'POST /api/session/logout')
          return sendJson(res, await sessions.remove(req, res, client));
        const delivery = path.match(/^\/api\/devices\/([0-9a-f-]{36})\/delivery$/);
        if (delivery)
          return sendJson(
            res,
            await manageDelivery(
              req,
              await accounts.authorize(req, client),
              db,
              c.pushKey,
              delivery[1]!,
              c.routes,
            ),
          );
        const remove = path.match(/^\/api\/devices\/([0-9a-f-]{36})$/);
        if (req.method === 'DELETE' && remove)
          return sendJson(res, await sessions.remove(req, res, client, remove[1]!));
      }
      if (personalRoute(req.method, path)) return await routes.forward(req, res, client, url);
      if (
        !url.search &&
        ['POST /api/account/start', 'GET /api/account/status'].includes(req.method + ' ' + path)
      ) {
        return sendJson(res, await accountRoute(req, client, attempts, provider, ledger, sessions));
      }
      if (req.method === 'GET' && path === '/api/session' && !url.search) {
        const access = canSignIn(c, client);
        const device = await sessions.session(req, res, client);
        if (device) {
          const minutes = client === 'web' ? undefined : c.HERSPACE_OFFLINE_MINUTES;
          const verified = Date.now();
          const offline = minutes
            ? {
                checkedAt: new Date(verified).toISOString(),
                until: new Date(
                  Math.min(Date.parse(device.expiresAt), verified + minutes * 60000),
                ).toISOString(),
                minutes,
              }
            : undefined;
          return sendJson(
            res,
            managedSession.parse({
              surface: 'managed',
              synthetic: false,
              ...device,
              ...(offline ? { offline } : {}),
              capabilities: { verify: access, devices: true, personal: true, setup: true },
              next: 'open',
            }),
          );
        }
        const enrollment = ledger.availability();
        const reconnect = !!c.routes && access;
        const enroll = !!(reconnect && enrollment?.open && enrollment.places > 0);
        return sendJson(
          res,
          managedSession.parse({
            surface: 'managed',
            synthetic: false,
            authenticated: false,
            capabilities: { verify: access, enroll, reconnect },
            enrollment,
            next: reconnect || enroll ? 'verify' : 'unavailable',
          }),
        );
      }
      throw new HTTPError(404, 'Request unavailable.');
    } catch (error) {
      if (!res.headersSent && error instanceof HTTPError && error.status === 401)
        sessions.markFailure(req, res, client);
      sendError(res, error);
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('close', () => {
    clearInterval(expiry);
    db.close();
  });
  return Object.assign(server, { stopPersonalRequests: () => routes.close() });
}
if (import.meta.main) {
  try {
    if (Object.keys(process.env).some((k) => /^HERSPACE_(?:APNS|VAPID|FCM)_/.test(k)))
      throw new Error('Keep private notification credentials in the dispatcher.');
    if (process.argv.length > 2) {
      if (process.argv[2] !== '--measure') throw new Error('Unsupported access command.');
      console.log(JSON.stringify(await measure(process.argv.slice(3), process.env)));
    } else {
      const settings = managedSettings(process.env);
      const server = managedServer(settings);
      server.on('error', () => {
        console.error('Could not start managed access.');
        process.exitCode = 1;
      });
      server.listen(settings.PORT, '127.0.0.1', () => {
        process.send?.('ready');
        console.log('Managed access is listening behind the HTTPS proxy.');
      });
      for (const signal of ['SIGTERM', 'SIGINT'])
        process.once(signal, () => {
          server.stopPersonalRequests();
          server.close();
        });
    }
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith('Check managed access settings:')
        ? error.message
        : 'Check the managed access configuration and private volume.',
    );
    process.exitCode = 1;
  }
}
