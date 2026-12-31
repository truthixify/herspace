import { spawnSync } from 'node:child_process';
import { createHash, randomUUID, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { renderPdf } from '../src/vault/pdf.ts';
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
  HERSPACE_QUALIFICATION_ENVIRONMENT: environment,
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
const principal = {
  channel: 'native',
  device: randomUUID(),
  session: randomUUID(),
  until: Date.now() + 60000,
};
const signed = signRequest(privateKey, target, principal);
const doc = await renderPdf('Document', (page) =>
  page.text('Report date: 2026-01-01').text('Searchable text'),
);
const form = new FormData();
form.append('file', new Blob([doc], { type: 'application/pdf' }), 'document.pdf');
const submission = new Response(form);
const entry = {
  owner,
  environment,
  path: '/api/vault/local',
  method: 'POST',
  body: Buffer.from(await submission.arrayBuffer()),
  headers: { 'content-type': submission.headers.get('content-type') },
};
const proof = signRequest(privateKey, entry, principal);
const range = { from: '2020-01-01', to: '2020-12-31' };
const stamp = createHash('sha256')
  .update(JSON.stringify(['owner', range, []]))
  .digest('hex');
const printable = {
  ...target,
  path: '/api/vault/visit-brief',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(
    JSON.stringify({
      action: 'preview',
      selection: {
        appointmentId: null,
        appointmentRevision: null,
        range,
        includeAppointment: false,
        questions: ['Discuss the original µg/mL units?'],
        selected: [],
        omissions: { count: 0, stamp },
      },
    }),
  ),
};
const printProof = signRequest(privateKey, printable, principal);
const run = randomUUID();
const marker = (action) => {
  const method = action ? 'POST' : 'GET',
    path = '/internal/qualification';
  const body = action ? JSON.stringify({ run, action }) : undefined;
  const headers = {
    'idempotency-key': run,
    ...(action ? { 'content-type': 'application/json' } : {}),
  };
  const delegated = signRequest(
    privateKey,
    { owner, environment, path, method, body: Buffer.from(body ?? ''), headers },
    'control',
  );
  return { method, body, headers: { ...headers, 'x-herspace-delegation': delegated } };
};
const build = createHash('sha256')
  .update(readFileSync('dist/release/owner/owner.js'))
  .digest('hex');
const update = process.env.HERSPACE_UPDATE_IMAGE_ID;
if (update !== undefined) {
  if (!/^sha256:[a-f0-9]{64}$/.test(update))
    throw new Error('Select a local application update image by ID.');
  env.HERSPACE_OWNER_UPDATE = environment + '@sha256:' + build;
}
const binding = signRequest(privateKey, { ...target, path: '/internal/binding' }, 'control');
const args = {
  check: [marker('begin'), marker(), marker('clear')],
  build,
  binding,
  preview: {
    body: printable.body.toString('base64'),
    headers: { ...printable.headers, 'x-herspace-delegation': printProof },
  },
  body: entry.body.toString('base64'),
  headers: { ...entry.headers, 'x-herspace-delegation': proof },
  size: doc.length,
};
const script =
  readFileSync(new URL('./owner-probe.mjs', import.meta.url), 'utf8') +
  '\nawait probe(' +
  JSON.stringify(signed) +
  ',' +
  JSON.stringify(args) +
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
    update ?? readFileSync('dist/release/owner-image.id', 'utf8').trim(),
    'node',
    '--input-type=module',
  ],
  { env: { ...process.env, ...env }, input: script, encoding: 'utf8', timeout: 35000 },
);
console.log(res.stdout);
if (res.status !== 0) {
  console.error('Owner image check failed', res.error?.code ?? res.signal ?? res.status);
  console.error(
    args.check
      .reduce(
        (safe, item) => safe.replaceAll(item.headers['x-herspace-delegation'], '[redacted]'),
        res.stderr,
      )
      .replaceAll(binding, '[redacted]')
      .replaceAll(printProof, '[redacted]')
      .replaceAll(signed, '[redacted]')
      .replaceAll(proof, '[redacted]')
      .slice(-600),
  );
  process.exitCode = 1;
}
