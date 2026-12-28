import { createPrivateKey } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { appleProvider } from './apple.js';
import { browserProvider } from './browser.js';
import { firebaseProvider } from './firebase.js';
import type { Provider } from './provider.js';

function read(path: string) {
  const info = lstatSync(path);
  if (
    !isAbsolute(path) ||
    realpathSync(path) !== path ||
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 16384 ||
    info.mode & 0o077
  )
    throw new Error('Use a private delivery credential file.');
  return readFileSync(path, 'utf8');
}
const account = z.object({
  type: z.literal('service_account'),
  client_email: z.email(),
  project_id: z.string(),
  private_key: z.string(),
});
export function configureProviders(env: NodeJS.ProcessEnv) {
  const providers: Provider[] = [];
  const configured = (prefix: string) =>
    Object.keys(env).some((name) => name.startsWith('HERSPACE_' + prefix + '_'));
  if (configured('APNS')) {
    const {
      HERSPACE_APNS_ENVIRONMENT: stage,
      HERSPACE_APNS_TEAM_ID: team,
      HERSPACE_APNS_KEY_ID: id,
      HERSPACE_APNS_KEY_FILE: file,
    } = z
      .object({
        HERSPACE_APNS_ENVIRONMENT: z.enum(['production', 'development']),
        HERSPACE_APNS_TEAM_ID: z.string(),
        HERSPACE_APNS_KEY_ID: z.string(),
        HERSPACE_APNS_KEY_FILE: z.string(),
      })
      .parse(env);
    providers.push(appleProvider(team, id, createPrivateKey(read(file)), stage));
  }
  if (configured('FCM')) {
    const config = account.parse(JSON.parse(read(z.string().parse(env.HERSPACE_FCM_ACCOUNT_FILE))));
    providers.push(
      firebaseProvider(
        config.project_id,
        config.client_email,
        createPrivateKey(config.private_key),
      ),
    );
  }
  if (configured('VAPID')) {
    const file = z.string().parse(env.HERSPACE_VAPID_KEY_FILE);
    if (file === env.HERSPACE_APNS_KEY_FILE) throw new Error('Keep delivery credentials separate.');
    providers.push(
      browserProvider(createPrivateKey(read(file)), z.string().parse(env.HERSPACE_VAPID_CONTACT)),
    );
  }
  if (!providers.length) throw new Error('Configure at least one delivery provider.');
  return providers;
}
