import { spawnSync } from 'node:child_process';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { signRequest } from '../src/managed/sign.ts';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pub = (k) => k.export({ type: 'spki', format: 'der' }).toString('base64url');
const owner = randomUUID(),
  environment = randomUUID();
const env = {
  HERSPACE_WAKE_ALLOCATION: randomUUID(),
  HERSPACE_WAKE_RESERVE_CENTS: '250',
  HERSPACE_OWNER_ID: owner,
  HERSPACE_ENVIRONMENT_ID: environment,
  HERSPACE_SURFACE: 'personal',
  HERSPACE_DEMO_MODE: 'false',
  HERSPACE_CONNECTOR_MODE: 'live',
  HERSPACE_SPRITE_REF: 'hs-' + randomUUID(),
  HERSPACE_SERVICE_END: new Date(Date.now() + 86400000).toISOString(),
  HERSPACE_AUTHORITY_PUBLIC_KEY: pub(publicKey),
  HERSPACE_SCHEDULER_PUBLIC_KEY: pub(generateKeyPairSync('ed25519').publicKey),
};
const target = {
  owner,
  environment,
  path: '/api/state',
  headers: {},
  body: Buffer.alloc(0),
  method: 'GET',
};
const signed = signRequest(privateKey, target, {
  channel: 'native',
  device: randomUUID(),
  session: randomUUID(),
  until: Date.now() + 60000,
});
const script =
  readFileSync(new URL('./owner-probe.mjs', import.meta.url), 'utf8') +
  '\nawait probe(' +
  JSON.stringify(signed) +
  ')\n';
const res = spawnSync(
  'docker',
  [
    'run',
    '-i',
    '--rm',
    '--platform',
    'linux/amd64',
    '--read-only',
    '--network=none',
    '--tmpfs',
    '/data:mode=0700,uid=1000,gid=1000',
    ...Object.keys(env).flatMap((k) => ['-e', k]),
    readFileSync('dist/release/owner-image.id', 'utf8').trim(),
    'node',
    '--input-type=module',
  ],
  { env: { ...process.env, ...env }, input: script, encoding: 'utf8', timeout: 35000 },
);
console.log(res.stdout);
if (res.status !== 0) {
  console.error(res.stderr.replaceAll(signed, '[redacted]').slice(-600));
  process.exitCode = 1;
}
