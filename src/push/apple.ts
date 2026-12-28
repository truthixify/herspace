import { once } from 'node:events';
import type { KeyObject } from 'node:crypto';
import {
  connect,
  sensitiveHeaders,
  type ClientHttp2Session,
  type IncomingHttpHeaders,
} from 'node:http2';
import { z } from 'zod';
import { copy, retry, signed, ttl, type Provider, type Result } from './provider.js';

export function appleResult(status: number, data: string, headers: IncomingHttpHeaders): Result {
  if (status === 200) return { outcome: 'accepted' };
  let reason: string | undefined;
  try {
    reason = z.object({ reason: z.string() }).parse(JSON.parse(data)).reason;
  } catch {
    reason = undefined;
  }
  if (
    (status === 410 && reason === 'Unregistered') ||
    (status === 400 && reason === 'BadDeviceToken')
  )
    return { outcome: 'lost' };
  if (status === 429 || status === 503)
    return retry(typeof headers['retry-after'] === 'string' ? headers['retry-after'] : undefined);
  return { outcome: status >= 500 ? 'unknown' : 'failed' };
}

export function appleProvider(
  team: string,
  id: string,
  key: KeyObject,
  environment: 'production' | 'development',
  connectApple: (origin: string) => ClientHttp2Session = connect,
): Provider {
  if (
    !/^[A-Z0-9]{10}$/.test(team) ||
    !/^[A-Z0-9]{10}$/.test(id) ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  )
    throw new Error('Check APNs delivery settings.');
  const production = environment === 'production';
  const authority = production
    ? 'https://api.push.apple.com'
    : 'https://api.sandbox.push.apple.com';
  const topic = production ? 'xyz.herspace.app' : 'xyz.herspace.app.development';
  let session: ClientHttp2Session | undefined;
  let auth: { token: string; issued: number } | undefined;
  function open() {
    if (session && !session.closed && !session.destroyed) return session;
    const socket = connectApple(authority);
    const drop = () => {
      if (session === socket) session = undefined;
    };
    socket.on('error', () => {
      drop();
      socket.destroy();
    });
    socket.once('goaway', () => {
      drop();
      socket.close();
    });
    socket.once('close', drop);
    socket.setTimeout(240000, () => socket.close());
    session = socket;
    return socket;
  }
  return {
    channel: 'apns',
    close: () => session?.destroy(),
    async prepare(address, signal) {
      if (address.channel !== 'apns') throw new Error('Apple address required.');
      const client = open();
      if (client.connecting) {
        try {
          await once(client, 'connect', { signal });
        } catch {
          client.destroy();
          throw new Error('Apple delivery unavailable.');
        }
      }
      const iat = Math.floor(Date.now() / 1000);
      if (!auth || auth.issued > iat || iat - auth.issued > 2400) {
        auth = { token: signed(key, { alg: 'ES256', kid: id }, { iss: team, iat }), issued: iat };
      }
      const bearer = auth.token;
      return async (notice, permit) => {
        signal.throwIfAborted();
        const payload = JSON.stringify({
          aps: { alert: copy, sound: 'default' },
          reference: notice.reference,
        });
        const expiration = String(Math.floor(Date.now() / 1000) + ttl(notice));
        if (client.destroyed || client.closed) throw new Error('Apple connection closed.');
        permit();
        const stream = client.request(
          {
            ':method': 'POST',
            ':path': '/3/device/' + address.token,
            authorization: 'bearer ' + bearer,
            'content-type': 'application/json',
            'apns-topic': topic,
            'apns-priority': '10',
            'apns-push-type': 'alert',
            'apns-expiration': expiration,
            'apns-id': notice.reference,
            'apns-collapse-id': notice.reference,
            [sensitiveHeaders]: [':path', 'authorization', 'apns-id', 'apns-collapse-id'],
          },
          { signal },
        );
        let headers: IncomingHttpHeaders = {};
        stream.once('response', (response) => {
          headers = response;
        });
        stream.end(payload);
        let body = '';
        stream.setEncoding('utf8');
        for await (const chunk of stream) {
          body += chunk;
          if (body.length > 4096) {
            stream.close();
            return { outcome: 'unknown' };
          }
        }
        const status = Number(headers[':status']);
        if (!status || headers['apns-id']?.toString().toLowerCase() !== notice.reference)
          return { outcome: 'unknown' };
        return appleResult(status, body, headers);
      };
    },
  };
}
