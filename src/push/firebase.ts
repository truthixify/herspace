import { type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { readServiceJson } from '../connectors/response.js';
import { copy, retry, signed, ttl, type Provider } from './provider.js';

const issuer = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/firebase.messaging';
const credential = z.object({
  access_token: z.string().regex(/^\S+$/),
  token_type: z.literal('Bearer'),
  expires_in: z.int().positive().max(3600),
});
const rejection = z.object({
  error: z.object({
    details: z.array(z.object({ '@type': z.string(), errorCode: z.string().optional() })),
  }),
});
export function firebaseProvider(project: string, email: string, key: KeyObject): Provider {
  if (
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
    !email.endsWith('@' + project + '.iam.gserviceaccount.com') ||
    key.asymmetricKeyType !== 'rsa' ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  )
    throw new Error('Check the Firebase delivery account.');
  let cached: { value: string; until: number } | undefined;
  async function access(signal: AbortSignal) {
    const now = Date.now();
    if (cached && cached.until > now + 60000) return cached.value;
    const iat = Math.floor(now / 1000);
    const assertion = signed(
      key,
      { alg: 'RS256', typ: 'JWT' },
      { iss: email, aud: issuer, scope, iat, exp: iat + 3600 },
    );
    const response = await fetch(issuer, {
      method: 'POST',
      signal,
      redirect: 'error',
      cache: 'no-store',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('Firebase authorization unavailable.');
    }
    const result = credential.parse(await readServiceJson(response, 16384));
    cached = { value: result.access_token, until: now + result.expires_in * 1000 };
    return cached.value;
  }
  return {
    channel: 'fcm',
    async prepare(address, signal) {
      if (address.channel !== 'fcm') throw new Error('Android address required.');
      const bearer = await access(signal);
      const prefix = 'projects/' + project + '/messages';
      return async (notice, permit) => {
        const message = {
          fid: address.fid,
          notification: copy,
          data: { reference: notice.reference },
          android: {
            priority: 'NORMAL',
            ttl: ttl(notice) + 's',
            restricted_package_name: 'xyz.herspace.app',
            notification: {
              channel_id: 'herspace_updates',
              tag: notice.reference,
              visibility: 'PRIVATE',
            },
          },
        };
        signal.throwIfAborted();
        permit();
        const response = await fetch('https://fcm.googleapis.com/v1/' + prefix + ':send', {
          method: 'POST',
          signal,
          headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message }),
          redirect: 'error',
          cache: 'no-store',
        });
        if (response.status === 401) cached = undefined;
        if ([429, 503].includes(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          return retry(response.headers.get('retry-after'));
        }
        const body = await readServiceJson(response, 16384).catch(() => null);
        if (response.status === 200) {
          const sent = z
            .object({
              name: z
                .string()
                .startsWith(prefix + '/')
                .min(prefix.length + 2),
            })
            .safeParse(body);
          return { outcome: sent.success ? 'accepted' : 'unknown' };
        }
        const error = rejection.safeParse(body);
        if (
          response.status === 404 &&
          error.success &&
          error.data.error.details.some(
            (d) =>
              d['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' &&
              d.errorCode === 'UNREGISTERED',
          )
        )
          return { outcome: 'lost' };
        return { outcome: response.status >= 500 ? 'unknown' : 'failed' };
      };
    },
  };
}
