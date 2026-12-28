import { randomUUID } from 'node:crypto';
import { get, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { afterEach, it, expect, vi } from 'vitest';
import { accessFixture, type Client } from './access-fixture.js';
import { openDatabase, transaction } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { log, now } from './fixtures.js';
import type { Cleanup } from '../src/access/removals.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';

const hour = 3600000;
const day = 24 * hour;
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of close.splice(0)) await stop();
});
const receipt = z
  .object({
    id: z.uuid(),
    active: z.string(),
    memory: z.string(),
    activeBy: z.iso.datetime(),
    backupsBy: z.iso.datetime(),
    backups: z.string(),
    box: z.literal('owner-controlled'),
    devices: z.string(),
  })
  .passthrough();
const descriptor = z.object({
  id: z.uuid(),
  status: z.string(),
  format: z.string(),
  expiresAt: z.string(),
});
const entry = z.object({ log: z.object({ id: z.uuid() }) });
const keyed = (id: string) => ({ 'idempotency-key': id });
async function verifyAction(
  client: Client,
  path: string,
  fields: object,
  operationId: string = randomUUID(),
  status = 200,
) {
  await client.verify();
  return client.request(path, { operationId, ...fields }, status, 'POST', keyed(operationId));
}
async function setup(cleanup?: Cleanup) {
  let target: string | null = null;
  const app = await accessFixture({ cleanup, scheduler: async () => target });
  close.push(app.close);
  const client = await app.client().pair();
  target = client.scope;
  const path = join(app.directory, 'spaces', client.scope + '.db');
  const grant = (name: string, granted = true) =>
    client.request('consents/' + name, { granted, version: 1 }, 200, 'PUT');
  const prepare = async (format = 'json', key: string = randomUUID()) =>
    descriptor.parse(await verifyAction(client, 'exports', { format }, key));
  const requestClosure = async (id: string = randomUUID(), cleanup = false) =>
    receipt.parse(await verifyAction(client, 'account/closure', { confirm: true, cleanup }, id));
  const status = async (id: string, retry = false) => {
    const visitor = app.client();
    await visitor.verify();
    return receipt.parse(
      await visitor.request(
        'removals/' + id + (retry ? '/retry' : ''),
        retry ? { confirm: true } : undefined,
      ),
    );
  };
  const backup = () => {
    const file = join(app.directory, randomUUID() + '.db');
    const db = openDatabase(path);
    try {
      db.prepare('VACUUM INTO ?').run(file);
    } finally {
      db.close();
    }
    return () => app.restart(() => copyFileSync(file, path));
  };
  const remove = async (kind: string, id: string, revision = 1, cleanup = false) =>
    z
      .object({ removal: receipt })
      .parse(
        await client.request(
          'history/' + kind + '/' + id,
          { confirm: true, cleanup },
          200,
          'DELETE',
          { 'if-match': String(revision) },
        ),
      ).removal;
  return { app, client, path, grant, prepare, status, requestClosure, remove, backup };
}
it('requires fresh owner verification and exports origin, units, time zone and version history once in structured or readable form', async () => {
  const { app, client, prepare, path } = await setup();
  const event = 'original-entry';
  const { log } = entry.parse(
    await client.request(
      'logs',
      {
        origin: 'android',
        timeZone: 'Asia/Tokyo',
        clientEventId: event,
        occurredAt: now,
        pain_level: 4,
        free_text: 'synthetic dated note',
      },
      200,
      'POST',
      keyed(event),
    ),
  );
  await client.request('history/log/' + log.id, { pain_level: 2 }, 200, 'PATCH', {
    'if-match': '1',
  });
  const operationId = randomUUID();
  await client.request('exports', { operationId }, 401, 'POST', keyed(operationId));
  const first = await prepare('json', operationId);
  expect(await prepare('json', operationId)).toEqual(first);
  await verifyAction(client, 'exports', { format: 'text' }, operationId, 409);
  const url = 'exports/' + first.id;
  const different = await app.client().pair('Elsewhere', 'june');
  const paired = await app.client().pair('Other device', 'iris', true);
  for (const other of [different, paired]) {
    await other.request(url, undefined, 404);
    await other.request(url + '/download', undefined, 404);
  }
  const exportFile = await client.raw(url + '/download');
  expect(exportFile.status).toBe(200);
  expect(exportFile.headers.get('cache-control')).toContain('no-store');
  expect(exportFile.headers.get('content-disposition')).toContain('herspace-history.json');
  const body = await exportFile.json();
  expect(body).toMatchObject({
    units: { pain_level: 'out of 10' },
    sources: [
      {
        origin: 'android',
        source_id: log.id,
        local_date: '2026-12-28',
        time_zone: 'Asia/Tokyo',
        revision: 2,
      },
    ],
    check_ins: [{ pain_level: 2, free_text: 'synthetic dated note' }],
    corrections: [{ revision: 1, snapshot: { value: { pain_level: 4 } } }],
  });
  expect(JSON.stringify(body)).not.toMatch(/digest|cookie|session_token|pairing|connection_id/);
  await expect
    .poll(async () => descriptor.parse(await client.request(url)).status)
    .toBe('retrieved');
  await client.request(url + '/download', undefined, 410);
  expect(await paired.request('exports')).toEqual({
    copies: [{ format: 'json', createdAt: now, status: 'retrieved' }],
  });
  expect(await different.request('exports')).toEqual({ copies: [] });
  expect(await prepare('json', operationId)).toMatchObject({ id: first.id, status: 'retrieved' });
  const plain = await prepare('text');
  const text = await (await client.raw('exports/' + plain.id + '/download')).text();
  for (const term of [
    'Private health history',
    'out of 10',
    'CORRECTIONS',
    'synthetic dated note',
    'Asia/Tokyo',
    log.id,
  ])
    expect(text).toContain(term);
  const db = new DatabaseSync(join(app.directory, 'access.db'), { readOnly: true });
  try {
    expect(db.prepare('SELECT count(*) n FROM exports').get()?.n).toBe(2);
    expect(JSON.stringify(db.prepare('SELECT * FROM exports').all())).not.toContain(
      'synthetic dated note',
    );
  } finally {
    db.close();
  }
  expect(readFileSync(path).length).toBeGreaterThan(0);
});

it('releases an interrupted transfer for the same device without allowing simultaneous downloads', async () => {
  const { client, path, prepare } = await setup();
  const db = openDatabase(path);
  try {
    const store = repositories(db);
    transaction(db, () => {
      for (let i = 0; i < 256; i++)
        store.logs.create({
          ...log,
          profile_id: 'owner',
          id: randomUUID(),
          free_text: 'fixture '.repeat(460),
        });
    });
  } finally {
    db.close();
  }
  const { id } = await prepare('json');
  const url = 'exports/' + id;
  const res = await new Promise<IncomingMessage>((resolve, reject) =>
    get(
      client.base() + '/api/' + url + '/download',
      {
        agent: false,
        headers: {
          cookie: client.cookie,
          'x-herspace-request': '1',
          'x-herspace-scope': client.scope,
        },
      },
      resolve,
    ).once('error', reject),
  );
  expect(res.statusCode).toBe(200);
  const closed = once(res, 'close');
  res.destroy();
  await closed;
  await expect.poll(async () => descriptor.parse(await client.request(url)).status).toBe('ready');
  const results = await Promise.all([client.raw(url + '/download'), client.raw(url + '/download')]);
  const success = results.filter((r) => r.ok);
  expect(success).toHaveLength(1);
  expect([409, 410]).toContain(results.find((r) => !r.ok)?.status);
  const accepted = z
    .object({ check_ins: z.array(z.object({ id: z.string() })) })
    .parse(await success[0]!.json());
  expect(accepted.check_ins).toHaveLength(256);
  expect(await results.find((r) => !r.ok)!.json()).toMatchObject({ code: expect.any(String) });
});

it('expires after 24 hours and invalidates a prepared export on deletion', async () => {
  const { client, prepare, app, remove } = await setup();
  const { log } = entry.parse(await client.request('logs', { mood: 'calm' }));
  const old = await prepare();
  await remove('log', log.id);
  await client.request('exports/' + old.id + '/download', undefined, 410);
  const current = await prepare();
  for (let i = 0; i < 2; i++) {
    app.advance(11 * hour);
    await client.request('session/refresh', {});
  }
  app.advance(2 * hour - 1);
  expect(await client.request('exports/' + current.id)).toMatchObject({ status: 'ready' });
  app.advance(1);
  expect(await client.request('exports/' + current.id)).toMatchObject({ status: 'expired' });
  await client.request('exports/' + current.id + '/download', undefined, 410);
});

it('suppresses old observations, local briefs, receipts, Box originals and provider work before a restored space is readable', async () => {
  const { app, client, path, remove, grant, backup } = await setup();
  await grant('box');
  await grant('memory');
  const records = z
    .object({ records: z.array(z.object({ id: z.uuid() })) })
    .parse(await client.request('vault/sync', {}));
  const report = records.records[0]!;
  const id = 'retired-observation';
  const data = {
    pain_level: 7,
    symptoms: ['fictional abdominal cramps'],
    free_text: 'removed synthetic note',
    timeZone: 'UTC',
    clientEventId: id,
    occurredAt: now,
  };
  const { log } = entry.parse(await client.request('logs', data, 200, 'POST', keyed(id)));
  const saved = z
    .object({ record: z.object({ id: z.uuid() }), markdown: z.string() })
    .parse(await client.request('vault/visit-brief', {}));
  expect(saved.markdown).toContain('fictional abdominal cramps');
  const restore = backup();
  const gateway = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  const a = await remove('log', log.id);
  const b = await remove('report', report.id);
  expect(a).toMatchObject({
    active: 'removed',
    memory: 'awaiting-approval',
    backups: 'suppressed',
  });
  expect(b).toMatchObject({ active: 'removed', box: 'owner-controlled' });
  await restore();
  const state = await client.request('state');
  expect(state).toMatchObject({
    todayLog: null,
    records: [{ id: saved.record.id, outdated: true }],
  });
  expect(JSON.stringify(state)).not.toMatch(
    /removed synthetic note|fictional abdominal cramps|November blood panel/,
  );
  expect(JSON.stringify(await client.request('history'))).not.toMatch(
    /removed synthetic note|cramps|November blood panel/,
  );
  await client.request('vault/records?id=' + report.id, undefined, 404);
  expect(await client.request('vault/records?id=' + saved.record.id)).toMatchObject({
    text: expect.stringMatching(/source was removed/i),
  });
  await client.request('logs', data, 409, 'POST', keyed(id));
  expect(await client.request('vault/sync', {})).toMatchObject({ count: 0 });
  const db = openDatabase(path);
  try {
    for (const table of ['memory_sources', 'entry_versions', 'provider_jobs', 'report_extractions'])
      expect(db.prepare('SELECT count(*) n FROM ' + table).get()?.n).toBe(0);
    expect(db.prepare('SELECT pdf FROM brief_files').get()?.pdf).toBeNull();
  } finally {
    db.close();
  }
  expect(gateway.mock.calls.some(([r]) => r.provider === 'box' && r.method === 'DELETE')).toBe(
    false,
  );
  expect((await app.client().pair('Second', 'iris', true)).scope).toBe(client.scope);
});

it('withholds cleanup after withdrawal, then tracks delayed refusal and verified retry without bringing the source back', async () => {
  const pending = Promise.withResolvers<'blocked'>();
  const called = Promise.withResolvers<void>();
  const cleanup = vi
    .fn<Cleanup>()
    .mockImplementationOnce(async () => {
      called.resolve();
      return pending.promise;
    })
    .mockResolvedValue('verified-removed');
  const { client, app, grant, remove, status } = await setup(cleanup);
  await grant('memory');
  const source = entry.parse(
    await client.request('logs', { free_text: 'synthetic sunflower diary' }),
  ).log;
  await grant('memory', false);
  const first = await remove('log', source.id);
  expect(first.memory).toBe('awaiting-approval');
  expect(cleanup).not.toHaveBeenCalled();
  const retry = status(first.id, true);
  await called.promise;
  try {
    expect((await status(first.id)).memory).toBe('processing');
    expect(await client.request('history?kind=log')).toMatchObject({ items: [] });
    await grant('memory');
    expect(await client.request('companion/chat', { text: 'sunflower' })).toMatchObject({
      memoryCitations: [],
    });
    expect(cleanup.mock.calls[0]![0]).toEqual({
      environment: client.scope,
      receiptId: first.id,
      sourceIds: [source.id],
    });
  } finally {
    pending.resolve('blocked');
  }
  expect((await retry).memory).toBe('blocked');
  await app.restart();
  expect((await status(first.id)).memory).toBe('blocked');
  expect((await status(first.id, true)).memory).toBe('verified-removed');
  expect((await status(first.id, true)).memory).toBe('verified-removed');
  expect(cleanup).toHaveBeenCalledTimes(2);
  const visitor = app.client();
  await visitor.verify('june');
  await visitor.request('removals/' + first.id, undefined, 401);
  const other = await app.client().pair('Another account', 'june');
  await other.verify('june');
  await other.request('removals/' + first.id, undefined, 404);
  await other.request('removals/' + first.id, undefined, 401);
});

it('routes approved memory-only removal through scoped connector requests without deleting the source or contacting Box', async () => {
  const { client, grant } = await setup();
  await grant('memory');
  const id = entry.parse(
    await client.request('logs', { free_text: 'unique private tracking words' }),
  ).log.id;
  const spy = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  await grant('memory', false);
  expect(spy).not.toHaveBeenCalled();
  const operationId = randomUUID();
  const run = () =>
    verifyAction(client, 'removals', { destination: 'memory', confirm: true }, operationId);
  const cleared = receipt.parse(await run());
  expect(cleared).toMatchObject({
    memory: 'simulated-removed',
    active: 'retained',
    box: 'owner-controlled',
  });
  expect(await run()).toEqual(cleared);
  expect(spy.mock.calls.map(([r]) => r.provider)).toEqual(['pinecone', 'pinecone', 'pinecone']);
  expect(spy.mock.calls[0]![0].path).toContain(
    '/namespaces/user:' + client.scope + '/documents/delete',
  );
  expect(JSON.parse(String(spy.mock.calls[0]![0].body))).toEqual({ ids: [id] });
  for (const [read] of spy.mock.calls.slice(1)) {
    expect(read.path).toContain('/namespaces/user:' + client.scope + '/documents/fetch');
    expect(JSON.parse(String(read.body))).toEqual({ ids: [id], include_fields: ['revision'] });
  }
  expect(JSON.stringify(spy.mock.calls)).not.toContain('unique private tracking words');
  expect(await client.request('history')).toMatchObject({ items: [{ id }] });
  await grant('memory');
  expect(await client.request('companion/chat', { text: 'tracking words' })).toMatchObject({
    memoryCitations: [],
  });
});

it('applies withdrawals and a memory-only removal to an older backup while retaining check-ins and later grants', async () => {
  const { client, grant, backup, path, app } = await setup();
  await grant('memory');
  await grant('document-memory');
  await grant('box');
  const { log } = entry.parse(await client.request('logs', { free_text: 'synthetic headwind' }));
  const restore = backup();
  await grant('memory', false);
  await grant('box', false);
  await verifyAction(client, 'removals', { confirm: true, destination: 'memory' });
  await restore();
  const received = async () =>
    z
      .object({
        consents: z.array(
          z.object({
            purpose: z.string(),
            granted: z.boolean(),
            withdrawnAt: z.string().nullable(),
          }),
        ),
      })
      .parse(await client.request('consents')).consents;
  for (const purpose of ['box', 'memory', 'document-memory']) {
    expect((await received()).find((row) => row.purpose === purpose)).toMatchObject({
      granted: false,
      withdrawnAt: now,
    });
  }
  const db = openDatabase(path);
  try {
    expect(db.prepare('SELECT * FROM memory_sources').all()).toEqual([]);
    expect(
      db.prepare('SELECT status FROM provider_jobs WHERE source_id=?').get(log.id),
    ).toMatchObject({ status: 'cancelled' });
  } finally {
    db.close();
  }
  expect(await client.request('history?kind=log')).toMatchObject({ items: [{ id: log.id }] });
  await grant('memory');
  await app.restart();
  expect((await received()).find((row) => row.purpose === 'memory')).toMatchObject({
    granted: true,
  });
  expect(await client.request('companion/chat', { text: 'headwind' })).toMatchObject({
    memoryCitations: [],
  });
  expect(await client.request('logs', { free_text: 'fresh fictional walk' })).toMatchObject({
    memorySynced: true,
  });
});

it('stops ordinary access and pending setup on closure, permits only a reverified receipt and prevents reopening a restored backup', async () => {
  const cleanup = vi.fn<Cleanup>().mockResolvedValue('verified-removed');
  const { app, client, grant, path, backup, requestClosure, prepare, status } =
    await setup(cleanup);
  const other = await app.client().pair('Second phone', 'iris', true);
  const pair = app.client();
  await pair.verify();
  const token = await pair.start(true);
  await grant('memory');
  await grant('box');
  await client.request('vault/sync', {});
  await client.request('logs', { free_text: 'private record xyz', pain_level: 7 });
  const saved = await prepare();
  const restore = backup();
  const stream = await other.raw('events');
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  expect((await reader.read()).value).toContain('connected');
  const key = randomUUID();
  await client.request(
    'account/closure',
    { operationId: key, confirm: true },
    401,
    'POST',
    keyed(key),
  );
  const closed = await requestClosure(key, true);
  expect(await status(key)).toEqual(closed);
  expect(closed).toMatchObject({
    active: 'removed',
    memory: 'verified-removed',
    devices: 'clear-on-contact',
    backups: 'suppressed',
  });
  expect(Date.parse(closed.activeBy) - Date.parse(now)).toBe(day);
  expect(Date.parse(closed.backupsBy) - Date.parse(now)).toBe(30 * day);
  expect((await reader.read()).done).toBe(true);
  for (const phone of [client, other]) {
    await phone.request('state', undefined, 401);
    await phone.request('events', undefined, 401);
    await phone.request('logs', { pain_level: 4 }, 401);
    await phone.request('exports/' + saved.id + '/download', undefined, 401);
  }
  await app.client().request('cron/tick', {}, 403);
  await pair.request(
    'devices/pair',
    { pairingToken: token.pairingToken, name: 'Late device' },
    401,
  );
  await client.request('removals/' + closed.id, undefined, 401);
  const again = await requestClosure(key, true);
  expect(again).toEqual(closed);
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(closed)).not.toMatch(
    /private record|pain_level|subject|environment|owner_id|profile_id|health|scope|source|email/,
  );
  const assertEmpty = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const table of [
        'profile',
        'daily_logs',
        'medical_records',
        'entry_sources',
        'reminders',
        'provider_jobs',
        'connector_traces',
        'write_receipts',
        'device_schedules',
        'consent_events',
        'memory_sources',
        'schedule_snapshots',
      ])
        expect(db.prepare('SELECT count(*) n FROM ' + table).get()?.n, table).toBe(0);
    } finally {
      db.close();
    }
  };
  assertEmpty();
  await restore();
  expect(await status(closed.id)).toEqual(closed);
  assertEmpty();
  const visitor = app.client();
  await visitor.verify();
  expect(await visitor.request('account/start', { reconnect: true })).toMatchObject({
    status: 'closed',
  });
  app.advance(30 * day);
  expect(await status(closed.id)).toMatchObject({
    active: 'removed',
    activeOverdue: false,
    backups: 'expiry-unverified',
  });
  const unrelated = await app.client().pair('June', 'june');
  await unrelated.request('state');
});

it('keeps an unresolved local purge visible past the deadline and can retry it without reopening personal access', async () => {
  const { client, app, path, status, requestClosure } = await setup();
  const db = openDatabase(path);
  db.exec(
    "CREATE TRIGGER hold BEFORE DELETE ON profile BEGIN SELECT RAISE(ABORT,'fixture retention failure'); END",
  );
  db.close();
  const result = await requestClosure();
  expect(result).toMatchObject({ active: 'blocked', activeOverdue: false });
  await client.request('state', undefined, 401);
  app.advance(day);
  expect(await status(result.id)).toMatchObject({ active: 'blocked', activeOverdue: true });
  const admin = openDatabase(path);
  admin.exec('DROP TRIGGER hold');
  admin.close();
  expect(await status(result.id, true)).toMatchObject({ active: 'removed', activeOverdue: true });
  await client.request('state', undefined, 401);
});
