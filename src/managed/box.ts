import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { lstatSync } from 'node:fs';
import { z } from 'zod';
import { boxAction, boxResult, type BoxResult } from '../connectors/box-flow.js';
import { cookie } from '../access/sessions.js';
import { HTTPError, jsonBody, readBody, sendJson } from '../server/http.js';
import type { Client } from './attempts.js';
import type { DeviceAccess } from './authorization.js';
import type { Settings } from './settings.js';
import { dispatch, smallResult, verifyDestination } from './routing.js';
import { canSignIn } from './identity.js';

const failure = () =>
  new HTTPError(503, 'Box sign-in is unavailable. Your local records are still here.');
const expired = () =>
  new HTTPError(400, 'Start again in Vault on the device you used to connect Box.');
const reasons = {
  unavailable: 'Box could not confirm this connection. Check your account before retrying.',
  mismatch:
    'This Box account or its permissions do not match your private space. Reconnect the original account.',
  changed: 'The Box account or terms changed. Review them before reconnecting.',
  cancelled: 'Box sign-in was cancelled. No file was selected.',
  expired: 'The Box request expired. Start again on this device.',
  busy: 'A Box request is already in progress. Check its status first.',
  unconfirmed: 'Box could not confirm the destination. Pause sharing and check your connection.',
};
const cookieName = '__Host-herspace_box';
async function exchange(c: Settings, raw: unknown) {
  const input = boxAction.parse(raw);
  if (!c.HERSPACE_BOX_LINK) throw failure();
  const socketPath = join(dirname(c.HERSPACE_ACCESS_DB_PATH), 'herspace-box.sock');
  let reply: BoxResult;
  try {
    const st = lstatSync(socketPath);
    if (!st.isSocket() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) throw failure();
    reply = await new Promise<BoxResult>((resolve, reject) => {
      const call = request(
        {
          socketPath,
          agent: false,
          path: '/box',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(60000),
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(failure());
            return;
          }
          void readBody(res, 16384)
            .then((bytes) => resolve(boxResult.parse(JSON.parse(bytes.toString('utf8')))))
            .catch(reject);
        },
      );
      call.on('error', reject);
      call.end(JSON.stringify({ origin: c.HERSPACE_ACCESS_ORIGIN, input }));
    });
  } catch {
    throw failure();
  }
  if (reply.type === 'failure')
    throw new HTTPError(reply.reason === 'unavailable' ? 503 : 409, reasons[reply.reason]);
  if (input.type !== reply.type) throw failure();
  return reply;
}
export async function boxRoute(
  c: Settings,
  accounts: DeviceAccess,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  client: Client,
) {
  const type = url.pathname.slice('/api/box/'.length),
    q = url.searchParams;
  if (type === 'open' || type === 'callback') {
    if (
      req.method !== 'GET' ||
      client !== 'web' ||
      req.headers.authorization ||
      req.headers['x-herspace-request'] ||
      (req.headers['sec-fetch-mode'] && req.headers['sec-fetch-mode'] !== 'navigate') ||
      q.size !== new Set(q.keys()).size
    )
      throw expired();
    const go = (where: string, value: string, life: number) => {
      res.writeHead(303, {
        'Set-Cookie':
          cookieName + '=' + value + '; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + life,
        Location: where,
      });
      res.end();
    };
    if (type === 'open') {
      if (q.size !== 1) throw expired();
      const result = await exchange(c, { type, ticket: q.get('ticket') });
      if (
        result.type !== 'open' ||
        new URL(result.destination).origin !== 'https://account.box.com'
      )
        throw expired();
      return go(result.destination, result.browser, 600);
    }
    const copies = req.headers.cookie
      ?.split(';')
      .filter((v) => v.trim().startsWith(cookieName + '='));
    const code = q.get('code') ?? undefined;
    if (
      copies?.length !== 1 ||
      Boolean(code) === q.has('error') ||
      (!code && q.get('error') !== 'access_denied')
    )
      throw expired();
    const result = await exchange(c, {
      type,
      state: q.get('state'),
      browser: cookie(req, cookieName),
      code,
    });
    if (result.type !== 'callback' || !canSignIn(c, result.client)) throw expired();
    const to =
      result.client === 'web'
        ? c.HERSPACE_ACCESS_ORIGIN + '/app/return'
        : c.HERSPACE_LINK_ORIGIN + '/identity/return';
    return go(to + '#box-' + result.reply, '', 0);
  }
  if (
    q.size ||
    !canSignIn(c, client) ||
    !['status', 'start', 'finish', 'connect', 'disconnect', 'cancel'].includes(type) ||
    (type === 'status' ? req.method !== 'GET' : req.method !== 'POST')
  )
    throw expired();
  const access = await accounts.authorize(req, client);
  const fields =
    type === 'status' ? {} : z.record(z.string(), z.unknown()).parse(await jsonBody(req));
  if ('principal' in fields || 'type' in fields) throw expired();
  if (type === 'status' && !c.HERSPACE_BOX_LINK) return sendJson(res, { type: 'unavailable' });
  access.check();
  const principal = {
    device: access.device.id,
    session: access.device.session,
    job: access.allocation.job,
  };
  const action = boxAction.parse({ ...fields, type, principal });
  if (!('principal' in action)) throw expired();
  if (action.type === 'disconnect') {
    if (!accounts.routes || !c.HERSPACE_BOX_LINK) throw failure();
    const signal = AbortSignal.timeout(30000);
    await verifyDestination(accounts.routes, access.allocation, signal, accounts.ledger.db);
    access.check();
    const pause = await dispatch(
      accounts.routes,
      access.allocation,
      {
        method: 'POST',
        path: '/api/vault/pause-box',
        body: Buffer.from('{}'),
        headers: { 'content-type': 'application/json' },
      },
      access.principal,
      signal,
    );
    if (!z.strictObject({ paused: z.literal(true) }).safeParse(await smallResult(pause)).success)
      throw failure();
    access.check();
  }
  const reply = await exchange(c, action);
  access.check();
  if (reply.type === 'open' || reply.type === 'callback') throw expired();
  return sendJson(res, reply);
}
