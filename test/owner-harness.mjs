import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signingKey, signRequest } from '../src/managed/sign.ts';
import { delegationField } from '../src/personal/delegation.ts';

export function issuerKey() {
  const encoded = generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'der' })
    .toString('base64url');
  return { ...signingKey(encoded), encoded };
}
export async function ownerHarness(t, assignment = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'herspace-runtime-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  const base = 'http://127.0.0.1:' + port;
  socket.close();
  await once(socket, 'close');
  const access = assignment.access ?? issuerKey(),
    schedule = assignment.schedule ?? issuerKey();
  const binding = {
    owner: assignment.owner ?? randomUUID(),
    environment: assignment.environment ?? randomUUID(),
  };
  const principal = {
    device: randomUUID(),
    session: randomUUID(),
    channel: 'web',
    until: Date.now() + 3600000,
  };
  const env = {
    HERSPACE_SURFACE: 'personal',
    HERSPACE_CONNECTOR_MODE: 'live',
    HERSPACE_DEMO_MODE: 'false',
    HERSPACE_SPRITE_REF: assignment.name ?? 'hs-' + randomUUID(),
    HERSPACE_SERVICE_END: new Date(assignment.end ?? Date.now() + 86400000).toISOString(),
    HERSPACE_AUTHORITY_PUBLIC_KEY: access.publicKey,
    HERSPACE_SCHEDULER_PUBLIC_KEY: schedule.publicKey,
    HERSPACE_OWNER_ID: binding.owner,
    HERSPACE_ENVIRONMENT_ID: binding.environment,
    HERSPACE_DB_PATH: join(root, 'data.db'),
    HERSPACE_BIND_HOST: '127.0.0.1',
    PORT: String(port),
  };
  const command = 'dist/release/owner/owner.js';
  const run = (args = [], override = {}) =>
    spawnSync(process.execPath, [command, ...args], {
      env: { ...env, ...override },
      encoding: 'utf8',
      timeout: 5000,
    });
  let child;
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await done, [0, null]);
  };
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const crash = async () => {
    const done = once(child, 'exit');
    assert.ok(child.kill('SIGKILL'));
    assert.deepEqual(await done, [null, 'SIGKILL']);
  };
  const start = async () => {
    child = spawn(process.execPath, [command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const [out] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    assert.equal(out.toString().trim(), 'Personal service ready.');
  };
  const request = (
    path = '/api/state',
    body = undefined,
    claim = principal,
    key = access.key,
    scope = binding,
    extra = {},
    method = body === undefined ? 'GET' : 'POST',
  ) => {
    const headers = {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extra,
    };
    const signed = signRequest(
      key,
      { ...scope, method, path, headers, body: Buffer.from(body ?? '') },
      claim,
    );
    return {
      method,
      headers: { ...headers, [delegationField]: signed },
      body,
      signal: AbortSignal.timeout(5000),
    };
  };
  const call = (...args) => fetch(base + (args[0] ?? '/api/state'), request(...args));
  return {
    base,
    principal,
    binding,
    env,
    access,
    schedule,
    run,
    stop,
    start,
    crash,
    request,
    call,
  };
}
