import type { IncomingMessage, ServerResponse } from 'node:http';
import { cookie } from '../access/sessions.js';
import { HTTPError, jsonBody, sendJson } from '../server/http.js';
import { Attempts, opaque, pending, startRequest, type Current, type Client } from './attempts.js';
import type { Settings } from './settings.js';

const browserCookie = '__Host-herspace_auth';
const application = 'xyz.herspace.app';
const invalid = () =>
  new HTTPError(400, 'This sign-in link is invalid or has expired. Start again in HerSpace.');
const one = (query: URLSearchParams, name: string) =>
  query.getAll(name).length === 1 ? query.get(name) : undefined;
export function associations(c: Settings, path: string, res: ServerResponse) {
  if (path === '/.well-known/apple-app-site-association' && c.HERSPACE_APPLE_APP_PREFIX) {
    const appID = c.HERSPACE_APPLE_APP_PREFIX + '.' + application;
    return sendJson(res, {
      webcredentials: { apps: [appID] },
      applinks: {
        details: [
          {
            appIDs: [appID],
            components: [{ '/': '/identity/return' }],
          },
        ],
      },
    });
  }
  if (path === '/.well-known/assetlinks.json' && c.HERSPACE_ANDROID_CERTIFICATES) {
    return sendJson(res, [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: application,
          sha256_cert_fingerprints: c.HERSPACE_ANDROID_CERTIFICATES,
        },
      },
    ]);
  }
  if (path === '/identity/return') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HerSpace</title><main><h1>HerSpace couldn’t finish this request</h1><p>Close this window and try again. Keep this link private.</p></main></html>',
    );
    return;
  }
  throw new HTTPError(404, 'Page unavailable.');
}
export function canSignIn(c: Settings, client: Client) {
  return (
    client === 'web' ||
    !!(
      c.HERSPACE_LINK_ORIGIN &&
      (client === 'ios' ? c.HERSPACE_APPLE_APP_PREFIX : c.HERSPACE_ANDROID_CERTIFICATES)
    )
  );
}
const complete = pending.extend({ reply: opaque });
export async function identityRoute(
  c: Settings,
  attempts: Attempts,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  client: Client,
  current?: Current,
) {
  const key = req.method + ' ' + url.pathname;
  const q = url.searchParams;
  if (key === 'GET /api/identity/open' || key === 'GET /api/identity/callback') {
    if (
      client !== 'web' ||
      req.headers.authorization ||
      req.headers['x-herspace-request'] ||
      (req.headers['sec-fetch-mode'] && req.headers['sec-fetch-mode'] !== 'navigate')
    )
      throw invalid();
    const redirect = (location: string, value: string, life: number) => {
      res.writeHead(303, {
        'Cache-Control': 'private, no-store',
        'Set-Cookie':
          browserCookie + '=' + value + '; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + life,
        Location: location,
      });
      res.end();
    };
    const allowAppleSession =
      c.HERSPACE_IOS_AUTH_SESSION === 'restricted' && !!c.HERSPACE_RESTRICTED_MEMBER;
    if (key === 'GET /api/identity/open') {
      const input = opaque.safeParse(one(q, 'ticket'));
      const appleSession = allowAppleSession && one(q, 'session') === 'apple';
      if (!input.success || q.size !== (appleSession ? 2 : 1)) throw invalid();
      const { url: destination, browser } = attempts.launch(input.data, appleSession);
      return redirect(destination, browser, 600);
    }
    const state = opaque.safeParse(one(q, 'state'));
    const browser = cookie(req, browserCookie);
    const appleSession = allowAppleSession && browser?.startsWith('apple.');
    const code = one(q, 'code'),
      error = one(q, 'error');
    if (
      !state.success ||
      !browser ||
      !opaque.safeParse(appleSession ? browser.slice('apple.'.length) : browser).success ||
      Boolean(code) === Boolean(error) ||
      q.getAll('code').length > 1 ||
      q.getAll('error').length > 1 ||
      (code && (!/^[\x21-\x7e]+$/.test(code) || code.length > 4096))
    )
      throw invalid();
    const result = await attempts.callback(
      state.data,
      browser,
      code ?? undefined,
      error === 'access_denied',
    );
    if (!canSignIn(c, result.client) || (appleSession && result.client !== 'ios')) throw invalid();
    const target =
      result.client === 'web'
        ? c.HERSPACE_ACCESS_ORIGIN + '/app/return'
        : appleSession
          ? 'xyz.herspace.app.auth:/identity/return'
          : c.HERSPACE_LINK_ORIGIN + '/identity/return';
    return redirect(target + '#' + result.reply, '', 0);
  }
  if (q.size || !canSignIn(c, client)) throw invalid();
  if (key === 'POST /api/identity/start') {
    return sendJson(res, attempts.start(client, startRequest.parse(await jsonBody(req)), current));
  }
  if (key === 'POST /api/identity/complete') {
    return sendJson(res, attempts.complete(client, complete.parse(await jsonBody(req)), current));
  }
  if (key === 'POST /api/identity/sign-out-check') {
    const body = await jsonBody(req);
    if (!body || typeof body !== 'object' || !('value' in body)) throw invalid();
    return sendJson(res, await attempts.signOutCheck(client, opaque.parse(body.value), current));
  }
  if (key === 'POST /api/identity/cancel') {
    attempts.cancel(client, pending.parse(await jsonBody(req)));
    return sendJson(res, { cancelled: true });
  }
  throw new HTTPError(404, 'Request unavailable.');
}
