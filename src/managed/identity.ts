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
    return sendJson(res, {
      applinks: {
        details: [
          {
            appIDs: [c.HERSPACE_APPLE_APP_PREFIX + '.' + application],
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
      '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Return to HerSpace</title><main><h1>Open HerSpace on this device</h1><p>If the app didn’t open, check that your device allows links to open in HerSpace. Start again in the app. Keep this page private.</p></main></html>',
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
    if (key === 'GET /api/identity/open') {
      const input = opaque.safeParse(one(q, 'ticket'));
      if (!input.success || q.size !== 1) throw invalid();
      const { url: destination, browser } = attempts.launch(input.data);
      return redirect(destination, browser, 600);
    }
    const state = opaque.safeParse(one(q, 'state'));
    const secret = opaque.safeParse(cookie(req, browserCookie));
    const code = one(q, 'code'),
      error = one(q, 'error');
    if (
      !state.success ||
      !secret.success ||
      Boolean(code) === Boolean(error) ||
      q.getAll('code').length > 1 ||
      q.getAll('error').length > 1 ||
      (code && (!/^[\x21-\x7e]+$/.test(code) || code.length > 4096))
    )
      throw invalid();
    const result = await attempts.callback(
      state.data,
      secret.data,
      code ?? undefined,
      error === 'access_denied',
    );
    const target =
      result.client === 'web'
        ? c.HERSPACE_ACCESS_ORIGIN + '/app/return'
        : c.HERSPACE_LINK_ORIGIN + '/identity/return';
    if (!canSignIn(c, result.client)) throw invalid();
    return redirect(target + '#' + result.reply, '', 0);
  }
  if (q.size || !canSignIn(c, client)) throw invalid();
  if (key === 'POST /api/identity/start') {
    return sendJson(res, attempts.start(client, startRequest.parse(await jsonBody(req)), current));
  }
  if (key === 'POST /api/identity/complete') {
    return sendJson(res, attempts.complete(client, complete.parse(await jsonBody(req)), current));
  }
  if (key === 'POST /api/identity/cancel') {
    attempts.cancel(client, pending.parse(await jsonBody(req)));
    return sendJson(res, { cancelled: true });
  }
  throw new HTTPError(404, 'Request unavailable.');
}
