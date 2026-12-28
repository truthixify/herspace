import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  HERSPACE_ACCESS_DB_PATH: z.string().min(1),
  HERSPACE_ACCESS_SECRET: z
    .string()
    .regex(/^[\w-]{43}$/)
    .refine((v) => Buffer.from(v, 'base64url').toString('base64url') === v),
  HERSPACE_LINK_ORIGIN: origin.optional(),
  HERSPACE_APPLE_APP_PREFIX: z
    .string()
    .regex(/^[A-Z\d]{10}$/)
    .optional(),
  HERSPACE_ANDROID_CERTIFICATES: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(fingerprint).nonempty())
    .optional(),
  WORKOS_CLIENT_ID: z.string().regex(/^client_[A-Za-z0-9]+$/),
  WORKOS_ORG_ID: z.string().regex(/^org_[A-Za-z0-9]+$/),
  WORKOS_ISSUER: address,
  WORKOS_API_KEY: z.string().regex(/^sk_[A-Za-z0-9_-]+$/),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
});
export type Settings = z.infer<typeof settings>;
export function managedSettings(env: NodeJS.ProcessEnv): Settings {
  const parsed = settings.safeParse(env);
  if (!parsed.success)
    throw new Error(
      'Check managed access settings: ' + parsed.error.issues.map((i) => i.path[0]).join(', '),
    );
  const c = parsed.data;
  if (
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
  return c;
}
const registryId = 0x48534143;
export function openRegistry(file: string) {
  if (!isAbsolute(file) || resolve(file) !== file || realpathSync(dirname(file)) !== dirname(file))
    throw new Error('Use a dedicated registry volume.');
  const parent = lstatSync(dirname(file));
  if (!parent.isDirectory() || parent.mode & 0o077)
    throw new Error('Use a private registry directory.');
  let fresh = false;
  try {
    closeSync(openSync(file, 'wx', 0o600));
    fresh = true;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077)
    throw new Error('Use a private registry file.');
  const db = new DatabaseSync(file);
  try {
    if (fresh) db.exec('PRAGMA application_id=' + registryId);
    if (db.prepare('PRAGMA application_id').get()?.application_id !== registryId)
      throw new Error('Incorrect registry volume.');
    db.exec(
      'PRAGMA busy_timeout=5000;PRAGMA secure_delete=ON;PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;',
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
