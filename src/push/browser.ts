import {
  createCipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { copy, retry, signed, ttl, type Notice, type Provider } from './provider.js';
import { p256, type Target } from './target.js';

type Subscription = Extract<Target, { channel: 'web-push' }>;
export function webMessage(target: Subscription, notice: Notice) {
  const client = Buffer.from(target.p256dh, 'base64url');
  const auth = Buffer.from(target.auth, 'base64url');
  const ephemeral = createECDH('prime256v1');
  const origin = ephemeral.generateKeys();
  const salt = randomBytes(16);
  const context = Buffer.concat([Buffer.from('WebPush: info\0'), client, origin]);
  // RFC 8291 binds the subscription and the fresh sender point in this order.
  const ikm = hkdfSync('sha256', ephemeral.computeSecret(client), auth, context, 32);
  const derive = (label: string, length: number) =>
    Buffer.from(
      hkdfSync('sha256', Buffer.from(ikm), salt, 'Content-Encoding: ' + label + '\0', length),
    );
  const cipher = createCipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(4096);
  header[4] = origin.length;
  const record = Buffer.from(JSON.stringify({ ...copy, reference: notice.reference }) + '\x02');
  return Buffer.concat([
    salt,
    header,
    origin,
    cipher.update(record),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

export function browserProvider(key: KeyObject, contact: string): Provider {
  if (
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
    !URL.canParse(contact) ||
    !['mailto:', 'https:'].includes(new URL(contact).protocol)
  )
    throw new Error('Use a Web Push contact and signing key.');
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  const applicationKey = p256.parse(
    Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from(jwk.y!, 'base64url'),
    ]).toString('base64url'),
  );
  return {
    channel: 'web-push',
    applicationKey,
    async prepare(address, signal) {
      if (address.channel !== 'web-push') throw new Error('Web Push address required.');
      const aud = new URL(address.endpoint).origin;
      const token = signed(
        key,
        { typ: 'JWT', alg: 'ES256' },
        { aud, exp: Math.floor(Date.now() / 1000) + 3600, sub: contact },
      );
      return async (notice, permit) => {
        const body = new Uint8Array(webMessage(address, notice));
        const headers = {
          Authorization: 'vapid t=' + token + ', k=' + applicationKey,
          TTL: String(ttl(notice)),
          Urgency: 'normal',
          Topic: notice.reference.replaceAll('-', ''),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
        };
        signal.throwIfAborted();
        permit();
        const response = await fetch(address.endpoint, {
          method: 'POST',
          body,
          signal,
          headers,
          redirect: 'error',
          cache: 'no-store',
        });
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 201) return { outcome: 'accepted' };
        if (response.status === 410 || response.status === 404) return { outcome: 'lost' };
        if ([429, 503].includes(response.status)) return retry(response.headers.get('retry-after'));
        return { outcome: response.status >= 500 || response.ok ? 'unknown' : 'failed' };
      };
    },
  };
}
