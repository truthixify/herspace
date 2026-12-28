import { createHash, createPublicKey } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { deviceActivity } from '../domain/inbox.js';
import { z } from 'zod';
const uuid = z.uuid();
const stamp = z.int().positive();
const scope = z.strictObject({
  sub: uuid,
  aud: uuid,
  jti: uuid,
  iat: stamp,
  exp: stamp,
  request: z.string().regex(/^[\w-]{43}$/),
  content: z.string().regex(/^[\w-]{43}$/),
});
export const claims = z.discriminatedUnion('iss', [
  scope.extend({
    iss: z.literal('herspace:access'),
    device: uuid,
    session: uuid,
    channel: z.enum(['web', 'native']),
    until: stamp,
    activity: deviceActivity.optional(),
    elevation: z
      .strictObject({ purpose: z.enum(['export', 'remove']), operation: uuid })
      .optional(),
  }),
  scope.extend({ iss: z.literal('herspace:schedule') }),
  scope.extend({ iss: z.literal('herspace:control') }),
]);
export type RequestClaims = z.infer<typeof claims>;
export type Principal = Pick<
  Extract<RequestClaims, { iss: 'herspace:access' }>,
  'device' | 'channel' | 'session' | 'until' | 'elevation' | 'activity'
>;
export const delegationHeader = Buffer.from(
  JSON.stringify({ alg: 'Ed25519', typ: 'herspace-request+jwt' }),
).toString('base64url');
export const delegationField = 'x-herspace-delegation';
export const sha = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('base64url');
export function requestFingerprint(method: string, target: string, headers: IncomingHttpHeaders) {
  return sha(
    JSON.stringify([
      method,
      target,
      headers['content-type'] ?? '',
      headers['if-match'] ?? '',
      headers['idempotency-key'] ?? '',
      headers['x-herspace-client'] ?? '',
    ]),
  );
}
export function readKey(encoded: string) {
  const bytes = Buffer.from(encoded, 'base64url');
  const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ type: 'spki', format: 'der' }).toString('base64url') !== encoded
  )
    throw new Error('A canonical Ed25519 public key is required.');
  return key;
}
