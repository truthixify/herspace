import { applicationPin } from '../personal/bundle.js';
import { reviewCheck, type IntakeCheck } from '../qualification/intake.js';
import { pushSecret } from '../push/target.js';
import { signingKey } from './sign.js';
import { authorityId, organization, pinnedImage } from '../provisioning/destination.js';
import { readOffer, type Offer } from '../provisioning/ledger.js';

import { z } from 'zod';

const origin = z
  .string()
  .regex(/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/)
  .refine((v) => URL.canParse(v) && new URL(v).origin === v);
const address = z.string().refine((v) => {
  if (!URL.canParse(v)) return false;
  const parsed = new URL(v);
  return (
    parsed.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash
  );
});
const fingerprint = z.string().regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/);
const settings = z.object({
  HERSPACE_ACCESS_ORIGIN: origin,
  HERSPACE_DOWNLOAD_MANIFEST_SHA256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  HERSPACE_OFFLINE_MINUTES: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.int().max(720))
    .optional(),
  HERSPACE_ACCESS_DB_PATH: z.string().min(1),
  HERSPACE_ACCESS_SECRET: z
    .string()
    .regex(/^[\w-]{43}$/)
    .refine((v) => Buffer.from(v, 'base64url').toString('base64url') === v),
  HERSPACE_BOX_LINK: z.literal('enabled').optional(),
  HERSPACE_LINK_ORIGIN: origin.optional(),
  HERSPACE_IOS_AUTH_SESSION: z.literal('restricted').optional(),
  HERSPACE_APPLE_APP_PREFIX: z
    .string()
    .regex(/^[A-Z\d]{10}$/)
    .optional(),
  HERSPACE_ANDROID_CERTIFICATES: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(fingerprint).nonempty())
    .optional(),
  WORKOS_AUDIT_STREAM_SECRET: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43,128}$/)
    .optional(),
  WORKOS_AUDIT_STREAM_SOURCE: z
    .string()
    .regex(/^[\w.-]{1,128}$/)
    .optional(),
  WORKOS_CLIENT_ID: z.string().regex(/^client_[A-Za-z0-9]+$/),
  HERSPACE_RESTRICTED_MEMBER: z
    .string()
    .regex(/^user_[A-Za-z0-9]+$/)
    .optional(),
  HERSPACE_STAGING_MEMBERS: z
    .string()
    .regex(/^user_[a-zA-Z0-9]+,user_[a-zA-Z0-9]+$/)
    .transform((v) => v.split(','))
    .optional(),
  WORKOS_ORG_ID: z.string().regex(/^org_[A-Za-z0-9]+$/),
  WORKOS_ISSUER: address,
  WORKOS_API_KEY: z.string().regex(/^sk_[A-Za-z0-9_-]+$/),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
});
const destination = z.object({
  HERSPACE_SPRITES_ORG: organization,
  HERSPACE_OWNER_IMAGE: pinnedImage,
  HERSPACE_OWNER_UPDATE: applicationPin.optional(),
  SPRITES_ROUTE_TOKEN: z.string().regex(/^\S+$/),
  HERSPACE_AUTHORITY_PRIVATE_KEY: z.string().regex(/^[\w-]{64}$/),
  HERSPACE_SCHEDULER_PUBLIC_KEY: z.string().regex(/^[\w-]{59}$/),
});
export function routingSettings(env: NodeJS.ProcessEnv) {
  if (!Object.keys(destination.shape).some((k) => env[k] !== undefined)) return;
  const parsed = destination.safeParse(env);
  if (!parsed.success) throw new Error('Check the private route settings.');
  const v = parsed.data;
  const { key, publicKey } = signingKey(v.HERSPACE_AUTHORITY_PRIVATE_KEY);
  return {
    key,
    token: v.SPRITES_ROUTE_TOKEN,
    organization: v.HERSPACE_SPRITES_ORG,
    auditOrganization:
      env.WORKOS_AUDIT_STREAM_SECRET && env.WORKOS_AUDIT_STREAM_SOURCE
        ? env.WORKOS_ORG_ID
        : undefined,
    image: v.HERSPACE_OWNER_IMAGE,
    update: v.HERSPACE_OWNER_UPDATE,
    keyId: authorityId(publicKey, v.HERSPACE_SCHEDULER_PUBLIC_KEY),
  };
}
export type RoutingSettings = NonNullable<ReturnType<typeof routingSettings>>;
export type Settings = z.infer<typeof settings> & {
  offer?: Offer;
  intake?: IntakeCheck;
  routes?: RoutingSettings;
  pushKey?: Buffer;
};
export function managedSettings(env: NodeJS.ProcessEnv): Settings {
  const parsed = settings.safeParse(env);
  if (!parsed.success)
    throw new Error(
      'Check managed access settings: ' + parsed.error.issues.map((i) => i.path[0]).join(', '),
    );
  const c = parsed.data;
  if (
    c.HERSPACE_STAGING_MEMBERS &&
    (!c.HERSPACE_RESTRICTED_MEMBER ||
      new Set([c.HERSPACE_RESTRICTED_MEMBER, ...c.HERSPACE_STAGING_MEMBERS]).size !== 3 ||
      !/^https:\/\/hs-stg-[a-f0-9]+\.fly\.dev$/.test(c.HERSPACE_ACCESS_ORIGIN) ||
      env.HERSPACE_PILOT_CAPACITY !== '1' ||
      env.HERSPACE_INTAKE_FILE ||
      !env.HERSPACE_PILOT_END ||
      !env.HERSPACE_HOST_UNTIL ||
      !(Date.parse(env.HERSPACE_PILOT_END) < Date.parse(env.HERSPACE_HOST_UNTIL)))
  )
    throw new Error('Verification accounts require a private staging deployment.');
  if (
    c.HERSPACE_IOS_AUTH_SESSION &&
    (!c.HERSPACE_RESTRICTED_MEMBER || !c.HERSPACE_APPLE_APP_PREFIX)
  )
    throw new Error(
      'Apple authentication sessions require a restricted member and an iOS application.',
    );
  if (
    !!c.WORKOS_AUDIT_STREAM_SECRET !== !!c.WORKOS_AUDIT_STREAM_SOURCE ||
    (c.WORKOS_AUDIT_STREAM_SECRET &&
      [
        c.HERSPACE_ACCESS_SECRET,
        c.WORKOS_API_KEY,
        env.HERSPACE_AUTHORITY_PRIVATE_KEY,
        env.SPRITES_ROUTE_TOKEN,
      ].includes(c.WORKOS_AUDIT_STREAM_SECRET))
  )
    throw new Error('Use a distinct stream secret and a dedicated source.');
  if (
    Object.keys(env).some((k) =>
      /^SPRITES_(?:PROVISION|INVENTORY)_|^HERSPACE_IMAGE_|^HERSPACE_SCHEDULER_PRIVATE/.test(k),
    ) ||
    env.SPRITE_ID ||
    env.SPRITE_NAME ||
    env.HERSPACE_SURFACE ||
    env.HERSPACE_DEMO_MODE ||
    env.HERSPACE_CONNECTOR_MODE
  )
    throw new Error(
      'Run the identity service separately from any personal or development runtime.',
    );
  if (
    c.HERSPACE_LINK_ORIGIN === c.HERSPACE_ACCESS_ORIGIN ||
    Boolean(c.HERSPACE_LINK_ORIGIN) !==
      Boolean(c.HERSPACE_ANDROID_CERTIFICATES || c.HERSPACE_APPLE_APP_PREFIX)
  )
    throw new Error(
      'Provide a separate HTTPS application link origin with a verified distribution identifier.',
    );
  const offer = readOffer(env);
  const routes = routingSettings(env);
  if (offer && !routes) throw new Error('Configure private routing before opening enrollment.');
  const pushKey = pushSecret(env);
  if (pushKey && !routes) throw new Error('Configure private routing for device delivery.');
  return { ...c, offer, intake: reviewCheck(env), routes, ...(pushKey ? { pushKey } : {}) };
}
