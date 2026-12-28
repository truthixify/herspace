import { afterEach, it, expect, vi } from 'vitest';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { accessFixture, type Fixture } from './access-fixture.js';
import { liveSettings } from './fixtures.js';
import { LocalEnvironments, Provisioning } from '../src/access/environments.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server/app.js';
import { openDatabase } from '../src/storage/db.js';
import { ensureProfile } from '../src/demo/personas.js';

let app: Fixture;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
});
const files = () =>
  readdirSync(join(app.directory, 'spaces')).filter((name) => name.endsWith('.db'));

it('reserves once during concurrent requests, handles interruption and reopens the same environment', async () => {
  app = await accessFixture();
  const a = app.client(),
    b = app.client();
  await a.verify();
  await b.verify();
  const opened = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const prepare = LocalEnvironments.prototype.prepare;
  const spy = vi
    .spyOn(LocalEnvironments.prototype, 'prepare')
    .mockImplementationOnce(async function (this: LocalEnvironments, id: string) {
      await prepare.call(this, id);
      opened.resolve();
      await release.promise;
      throw new Error('simulated interrupted provisioning');
    });
  const attempts = vi.spyOn(Provisioning.prototype, 'start');
  const first = a.request('account/start', {});
  await opened.promise;
  const second = b.request('account/start', {});
  await expect.poll(() => attempts.mock.calls.length).toEqual(2);
  const pending = await b.request('account/status');
  expect(pending).toMatchObject({ status: 'pending' });
  const same = files();
  expect(same).toHaveLength(1);
  await a.request('state', undefined, 401);
  release.resolve();
  const failure = await first;
  expect(failure).toMatchObject({ status: 'retryable', reference: expect.any(String) });
  expect(await second).toEqual(failure);
  expect(spy).toHaveBeenCalledTimes(1);
  await app.restart();
  await a.pair();
  const value = await a.request('logs', { free_text: 'fictional private note', pain_level: 4 });
  expect(value).toMatchObject({ log: { free_text: 'fictional private note' } });
  await app.restart();
  await b.pair('New phone', 'iris', true);
  expect(b.scope).toBe(a.scope);
  expect(files()).toEqual(same);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(await b.request('state')).toMatchObject({
    todayLog: { pain_level: 4 },
    demo: false,
    records: [],
  });
  const meta = new DatabaseSync(join(app.directory, 'access.db'), { readOnly: true });
  try {
    const stored = ['bindings', 'devices', 'pairings'].flatMap((table) =>
      meta.prepare('SELECT * FROM ' + table).all(),
    );
    expect(JSON.stringify(stored)).not.toContain('fictional private note');
    expect(JSON.stringify(stored)).not.toContain(b.cookie.split('=')[1]);
    expect(JSON.stringify(stored)).not.toContain('local:iris');
    expect(meta.prepare('SELECT count(*) n FROM bindings').get()?.n).toBe(1);
  } finally {
    meta.close();
  }
});

it('resumes a pending reservation and handles capacity and missing recovery without a fallback', async () => {
  app = await accessFixture({ capacity: 1 });
  const a = app.client(),
    b = app.client();
  await a.verify();
  await b.verify('june');
  await b.request('account/start', { reconnect: true }, 404);
  const pause = vi
    .spyOn(LocalEnvironments.prototype, 'prepare')
    .mockRejectedValueOnce(new Error('not reachable'));
  expect(await a.request('account/start', {})).toMatchObject({ status: 'retryable' });
  expect(await b.request('account/start', {})).toMatchObject({ status: 'unavailable' });
  expect(await b.request('session')).toMatchObject({ authenticated: false, sample: false });
  await b.request('logs', { free_text: 'unsent' }, 401);
  await b.request('sample/state', undefined, 401);
  await a.start();
  expect(pause).toHaveBeenCalledTimes(2);
  expect(files()).toHaveLength(1);
});

it('requires sign-in, matching single-use pairing, exact origin, session scope and fresh verification', async () => {
  app = await accessFixture();
  const a = app.client(),
    b = app.client();
  for (const path of [
    'state',
    'devices',
    'events',
    'vault/records',
    'sprite/inspect',
    'account/status',
    'exports/a/download',
  ])
    await a.request(path, undefined, 401);
  await a.request('account/start', {}, 401);
  await a.request('identity/preview', { persona: 'iris' }, 403, 'POST', {
    origin: 'https://unrelated.example',
  });
  await a.request('identity/preview', { persona: 'iris' }, 403, 'POST', {
    'x-herspace-request': '',
  });
  await a.verify();
  const ticket = await a.start();
  await b.verify('june');
  const payload = { pairingToken: ticket.pairingToken, name: 'First phone' };
  await b.request('devices/pair', payload, 401);
  await a.request('devices/pair', payload);
  await b.verify();
  await b.request('devices/pair', payload, 401);
  await b.verify();
  const issued = await b.start();
  app.advance(300001);
  await b.request('account/status', undefined, 401);
  await b.verify();
  await b.request('devices/pair', { ...payload, pairingToken: issued.pairingToken }, 401);
  await a.request('logs', { pain_level: 1 }, 409);
  await a.request('sample/start', {}, 409);
  await b.pair();
  await b.request('devices/' + b.id, {}, 401, 'DELETE');
  await b.verify('june');
  await b.request('devices/' + b.id, {}, 401, 'DELETE');
  const old = b.cookie;
  await b.request('session/refresh', {});
  expect(b.cookie).not.toBe(old);
  await b.request('state', undefined, 401, 'GET', { cookie: old });
  await b.request('state');
  app.advance(12 * 3600000);
  await b.request('state', undefined, 401);
  await b.request('session/refresh', {}, 401);
});

it('separates device streams, revokes immediately and keeps another owner and the second phone active', async () => {
  app = await accessFixture();
  const a = await app.client().pair('Laptop');
  const b = await app.client().pair('Phone', 'iris', true);
  const other = await app.client().pair('Tablet', 'june');
  expect(other.scope).not.toBe(a.scope);
  expect(await b.request('devices')).toEqual({
    devices: expect.arrayContaining([
      { name: 'Laptop', current: false, id: a.id, lastUsed: expect.any(String) },
      { name: 'Phone', current: true, id: b.id, lastUsed: expect.any(String) },
    ]),
  });
  const opened = await Promise.all(
    [a, b, other].map(async (client) => {
      const res = await client.raw('events');
      expect(res.status).toBe(200);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      expect((await reader.read()).value).toMatch(/connected/);
      return reader;
    }),
  );
  const [one, two, third] = opened;
  const pending = app.client();
  await pending.verify();
  const ticket = await pending.start();
  await a.request('logs', { pain_level: 4, free_text: 'first owner only' });
  for (const reader of [one, two]) expect((await reader!.read()).value).toContain('log_saved');
  const second = await other.request('logs', { pain_level: 2, free_text: 'second owner only' });
  const otherId = z.object({ log: z.object({ id: z.string() }) }).parse(second).log.id;
  expect((await third!.read()).value).toContain(otherId);
  expect(await b.request('state')).toMatchObject({ todayLog: { free_text: 'first owner only' } });
  expect(await other.request('state')).toMatchObject({
    todayLog: { free_text: 'second owner only' },
  });
  await b.verify();
  await b.request('devices/' + other.id, {}, 404, 'DELETE');
  await b.verify();
  await b.request('devices/' + a.id, {}, 200, 'DELETE');
  expect((await one!.read()).done).toBe(true);
  await a.request('state', undefined, 401);
  await a.request('events', undefined, 401);
  await a.request('logs', { pain_level: 5 }, 401);
  await pending.request('devices/pair', { name: 'Third', pairingToken: ticket.pairingToken }, 401);
  await b.request('logs', { pain_level: 3 });
  expect((await two!.read()).value).toContain('log_saved');
  await b.request('session/logout', {});
  expect((await two!.read()).done).toBe(true);
  await b.request('state', undefined, 401);
  await other.request('state');
  app.advance(12 * 3600000);
  const renewed = await app.client().pair('Fresh', 'june', true);
  await renewed.request('logs', { pain_level: 5 });
  expect((await third!.read()).done).toBe(true);
});

it('uses distinct server-selected memory namespaces and blocks swapped owner storage after a restart', async () => {
  app = await accessFixture();
  const a = await app.client().pair('Phone');
  const b = await app.client().pair('Laptop', 'june');
  await a.request('consents/memory', { granted: true, version: 1 }, 200, 'PUT');
  await b.request('consents/memory', { granted: true, version: 1 }, 200, 'PUT');
  const gateway = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  await a.request('logs', { free_text: 'fixture A' });
  await b.request('logs', { free_text: 'fixture B' });
  const paths = gateway.mock.calls.map(([operation]) => operation.path);
  expect(paths).toEqual(
    expect.arrayContaining([
      expect.stringContaining('/namespaces/user:' + a.scope + '/'),
      expect.stringContaining('/namespaces/user:' + b.scope + '/'),
    ]),
  );
  expect(paths.every((path) => !path.includes('user:owner'))).toBe(true);
  await app.restart(() => {
    const path = (id: string) => join(app.directory, 'spaces', id + '.db');
    copyFileSync(path(a.scope), path(b.scope));
  });
  const refused = await b.request('state', undefined, 503);
  expect(JSON.stringify(refused)).not.toContain('fixture A');
  expect(await a.request('state')).toMatchObject({ todayLog: { free_text: 'fixture A' } });
});

it('isolates preset-only visitors and discards samples on reset and exit', async () => {
  app = await accessFixture({ sampleOnly: true });
  const a = app.client(),
    b = app.client();
  expect(await a.request('health')).toEqual({ ok: true, mode: 'preview' });
  await a.request('sprite/inspect', undefined, 403);
  await a.request('account/start', {}, 403);
  await a.request('identity/preview', { persona: 'iris' }, 403);
  const initial = await a.request('sample/start', {});
  expect(initial).toMatchObject({
    sample: true,
    profile: { display_name: 'Amara' },
    conversations: [],
  });
  const other = await b.request('sample/start', {});
  const id = z.object({ scope: z.uuid() });
  expect(id.parse(initial).scope).not.toBe(id.parse(other).scope);
  for (const path of [
    'logs',
    'companion/chat',
    'companion/voice',
    'vault/upload',
    'demo/load-persona',
  ])
    await a.request(path, { text: 'personal text' }, 403);
  await a.request(
    'sample/action',
    { preset: 'voice', previewTranscript: 'reject arbitrary text' },
    400,
  );
  const audio = new FormData();
  audio.append('audio', new Blob(['private']), 'sample.wav');
  await a.request('sample/action', audio, 415);
  expect(await a.request('sample/action', { preset: 'voice' })).toMatchObject({
    conversations: [{ input_mode: 'voice' }],
  });
  expect(await a.request('sample/action', { preset: 'document' })).toMatchObject({
    conversations: [{ input_mode: 'voice' }, { input_mode: 'text' }],
  });
  expect(await b.request('sample/state')).toMatchObject({ conversations: [] });
  expect(await a.request('sample/reset', { persona: 'nadia' })).toMatchObject({
    profile: { display_name: 'Nadia' },
    conversations: [],
  });
  expect(await a.request('sample/action', { preset: 'movement' })).toMatchObject({ kicksToday: 1 });
  await a.request('sample/exit', {});
  await a.request('sample/state', undefined, 401);
  app.advance(1800001);
  await b.request('sample/state', undefined, 401);
});

it('keeps public output minimal, guards inspection and separates scheduled calls from the device', async () => {
  let serviceTarget: string | null = null;
  app = await accessFixture({ scheduler: async () => serviceTarget });
  const visitor = app.client();
  expect(await visitor.request('health')).toEqual({ ok: true, mode: 'preview' });
  const output = vi.spyOn(console, 'log');
  const owner = await app.client().pair();
  await owner.request('logs', { free_text: 'synthetic confidential entry' });
  const error = await owner.request('logs', { notAllowed: 'synthetic confidential entry' }, 400);
  expect(error).toMatchObject({
    code: 'invalid_request',
    reference: expect.any(String),
    retryable: false,
  });
  expect(JSON.stringify(error)).not.toContain('synthetic confidential entry');
  expect(output).not.toHaveBeenCalled();
  expect(await owner.request('sprite/inspect')).toMatchObject({
    dbPath: join(app.directory, 'spaces', owner.scope + '.db'),
    zeroKeysVerified: true,
  });
  await owner.request('sprite/verify-box-guard', {}, 403);
  await owner.request('demo/load-persona', { persona: 'amara' }, 403);
  await owner.request('cron/tick', {}, 403);
  serviceTarget = owner.scope;
  expect(await visitor.request('cron/tick', {})).toMatchObject({ delivered: expect.any(Number) });
  await visitor.request('cron/tick', { simulate: true }, 400);
  await visitor.request('state', undefined, 401);
});

it('rejects an unprotected personal service and never adopts a seeded database', () => {
  const db = openDatabase(':memory:');
  const config = loadConfig({ HERSPACE_SURFACE: 'personal' });
  try {
    expect(() => createApp({ db, config })).toThrow(/owner and device/);
    expect(() => createApp({ db, config: loadConfig(liveSettings) })).toThrow(/owner and device/);
    ensureProfile(db, 'amara', new Date());
    expect(() =>
      createApp({
        db,
        config,
        gate: {
          environment: 'private',
          scheduler: () => false,
          authorize: () => {
            throw new Error('Blocked');
          },
        },
      }),
    ).toThrow(/dedicated/);
  } finally {
    db.close();
  }
});
