import { createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  claims,
  delegationHeader,
  requestFingerprint,
  sha,
  type Principal,
} from '../personal/delegation.js';
import type { Binding } from '../personal/store.js';
export type DelegationTarget = Binding & {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Uint8Array;
};
export function signingKey(base64url: string) {
  const key = createPrivateKey({
    key: Buffer.from(base64url, 'base64url'),
    type: 'pkcs8',
    format: 'der',
  });
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ type: 'pkcs8', format: 'der' }).toString('base64url') !== base64url
  )
    throw new Error('Configure the private authority key.');
  return {
    key,
    publicKey: createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url'),
  };
}
export function signRequest(
  key: KeyObject,
  target: DelegationTarget,
  principal: Principal | 'schedule' | 'control',
) {
  const now = Math.floor(Date.now() / 1000);
  const principalFields =
    typeof principal === 'string'
      ? { iss: 'herspace:' + principal }
      : { iss: 'herspace:access', ...principal };
  const value = claims.parse({
    ...principalFields,
    sub: target.owner,
    aud: target.environment,
    jti: randomUUID(),
    iat: now,
    exp: now + 60,
    request: requestFingerprint(target.method, target.path, target.headers),
    content: sha(target.body),
  });
  const encoded = delegationHeader + '.' + Buffer.from(JSON.stringify(value)).toString('base64url');
  return encoded + '.' + sign(null, Buffer.from(encoded), key).toString('base64url');
}
