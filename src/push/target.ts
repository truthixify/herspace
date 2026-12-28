import { createCipheriv, createDecipheriv, createHmac, ECDH, randomBytes } from 'node:crypto';
import { z } from 'zod';

function encoded(value: string, size: number) {
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === size && bytes.toString('base64url') === value;
}
export const p256 = z
  .string()
  .length(87)
  .refine((v) => {
    if (!encoded(v, 65)) return false;
    try {
      const input = Buffer.from(v, 'base64url');
      const converted = ECDH.convertKey(input, 'prime256v1');
      return typeof converted !== 'string' && converted.equals(input);
    } catch {
      return false;
    }
  });
const pushEndpoint = z
  .string()
  .max(3072)
  .refine((value) => {
    if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_./:~-]+$/.test(value) || !URL.canParse(value))
      return false;
    const u = new URL(value);
    if (u.href !== value) return false;
    return (
      (u.hostname === 'fcm.googleapis.com' &&
        /^\/(?:fcm\/send|wp\/[^/]+)\/[^/]+$/.test(u.pathname)) ||
      (u.hostname === 'updates.push.services.mozilla.com' &&
        /^\/wpush\/v\d+\/[^/]+$/.test(u.pathname)) ||
      (u.hostname === 'web.push.apple.com' && u.pathname.length > 10)
    );
  });
export const target = z.discriminatedUnion('channel', [
  z.strictObject({
    channel: z.literal('apns'),
    token: z.string().regex(/^(?:[0-9a-f]{2}){16,512}$/),
  }),
  z.strictObject({ channel: z.literal('fcm'), fid: z.string().regex(/^[a-zA-Z0-9_-]{22}$/) }),
  z.strictObject({
    channel: z.literal('web-push'),
    endpoint: pushEndpoint,
    p256dh: p256,
    auth: z
      .string()
      .length(22)
      .refine((v) => encoded(v, 16)),
  }),
]);
export type Target = z.infer<typeof target>;
export type Channel = Target['channel'];
export const channels = { ios: 'apns', android: 'fcm', web: 'web-push' } as const;
export function pushSecret(env: NodeJS.ProcessEnv) {
  const value = env.HERSPACE_PUSH_SECRET;
  if (value === undefined) return;
  if (
    !encoded(value, 32) ||
    [env.HERSPACE_ACCESS_SECRET, env.WORKOS_AUDIT_STREAM_SECRET, env.SPRITES_ROUTE_TOKEN].includes(
      value,
    )
  )
    throw new Error('Use a separate delivery secret.');
  return Buffer.from(value, 'base64url');
}
export function keyStamp(key: Buffer, text: string) {
  return createHmac('sha256', key).update(text).digest('base64url');
}
export function destination(key: Buffer, address: Target) {
  return keyStamp(
    key,
    address.channel +
      '|' +
      ('endpoint' in address
        ? address.endpoint
        : address.channel === 'fcm'
          ? address.fid
          : address.token),
  );
}
function binding(device: string, generation: number) {
  return Buffer.from(JSON.stringify(['delivery', device, generation]));
}
export function seal(key: Buffer, address: Target, device: string, generation: number) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(binding(device, generation));
  const body = cipher.update(JSON.stringify(address));
  return Buffer.concat([iv, body, cipher.final(), cipher.getAuthTag()]);
}
export function unseal(key: Buffer, sealed: Uint8Array, device: string, generation: number) {
  const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  cipher.setAAD(binding(device, generation));
  cipher.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]);
  try {
    return target.parse(JSON.parse(text.toString()));
  } finally {
    text.fill(0);
  }
}
