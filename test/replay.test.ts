import { removeTrackingColumns } from './previous-tracking-schema.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { accessFixture, type Client } from './access-fixture.js';
import { initialSchema, openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { loadConfig } from '../src/config.js';
import { createRuntime } from '../src/server/runtime.js';
import { saveLog } from '../src/server/actions.js';
import { processMemory, drainMemory } from '../src/agent/jobs.js';
import {
  profile,
  period,
  log,
  session,
  conversation,
  record,
  reminder,
  trace,
  now,
} from './fixtures.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});
const stored = z.object({
  log: z.object({ id: z.uuid(), log_date: z.string() }),
  receipt: z.object({
    replayed: z.boolean(),
    entryId: z.uuid(),
    clientEventId: z.string(),
    receivedAt: z.string(),
  }),
});
const event = (id: string, fields: object = {}) => ({
  clientEventId: id,
  occurredAt: now,
  timeZone: 'UTC',
  ...fields,
});
const headers = (key: string) => ({ 'idempotency-key': key, 'x-herspace-client': 'current' });
const post = <T extends { clientEventId: string }>(
  c: Client,
  body: T,
  status = 200,
  path = 'logs',
) => c.request(path, body, status, 'POST', headers(body.clientEventId));
async function setup() {
  const app = await accessFixture();
  cleanups.push(app.close);
  const phone = await app.client().pair();
  const path = join(app.directory, 'spaces', phone.scope + '.db');
  return { app, phone, path };
}
it('recovers a dropped response across restart and counts an intentional second movement separately', async () => {
  const { app, phone, path } = await setup();
  await phone.request('profile', { timezone: 'UTC' }, 200, 'PATCH');
  const { episodeId } = z
    .object({ episodeId: z.uuid() })
    .parse(
      await post(phone, event('start-tracking', { dueDate: '2027-05-28' }), 200, 'pregnancies'),
    );
  const other = await app.client().pair('Other', 'iris', true);
  await post(phone, event('symptoms-today', { episodeId, symptoms: ['headache'], mood: 'calm' }));
  const body = event('intentional-kick-1', { episodeId, fetal_kicks: 1 });
  const lost = await phone.raw('logs', body, 'POST', headers(body.clientEventId));
  expect(lost.status).toBe(200);
  await lost.body!.cancel();
  await app.restart();
  const first = stored.parse(await post(other, body));
  expect(first.receipt).toMatchObject({ entryId: first.log.id, replayed: true, receivedAt: now });
  expect(stored.parse(await post(phone, body))).toEqual(first);
  expect(await phone.request('state')).toMatchObject({
    kicksToday: 1,
    todayLog: { symptoms_json: ['headache'], mood: 'calm' },
  });
  await post(phone, { ...body, fetal_kicks: 2 }, 409);
  const second = { ...body, clientEventId: 'intentional-kick-2' };
  const parallel = await Promise.all([post(phone, second), post(other, second)]);
  const receipts = parallel.map((item) => stored.parse(item).receipt);
  expect(new Set(receipts.map((r) => r.entryId)).size).toBe(1);
  expect(receipts.filter((r) => r.replayed)).toHaveLength(1);
  expect(await phone.request('state')).toMatchObject({ kicksToday: 2 });
  const db = new DatabaseSync(path);
  try {
    db.prepare('UPDATE write_receipts SET removed=1 WHERE event_id=?').run(body.clientEventId);
    await post(phone, body, 409);
    expect(
      db.prepare("SELECT COUNT(*) total FROM entry_sources WHERE kind='movement'").get()?.total,
    ).toBe(2);
  } finally {
    db.close();
  }
});
it('keeps the original day after travel, skips a stale follow-up and accepts only a declared older client', async () => {
  const { app, phone, path } = await setup();
  const body = event('midnight-report-1', {
    occurredAt: '2026-12-27T23:58:00-05:00',
    timeZone: 'America/New_York',
    pain_level: 7,
  });
  const first = stored.parse(await post(phone, body));
  expect(first.log.log_date).toBe('2026-12-27');
  await phone.request('profile', { timezone: 'Asia/Tokyo' }, 200, 'PATCH');
  app.advance(100000);
  expect(stored.parse(await post(phone, body)).log).toEqual(first.log);
  const db = new DatabaseSync(path);
  try {
    expect(
      db.prepare('SELECT * FROM entry_sources WHERE source_id=?').get(first.log.id),
    ).toMatchObject({
      occurred_at: '2026-12-28T04:58:00.000Z',
      time_zone: 'America/New_York',
      received_at: now,
      local_date: '2026-12-27',
    });
    expect(
      db.prepare("SELECT count(*) n FROM reminders WHERE kind='relief_checkin'").get()?.n,
    ).toBe(0);
  } finally {
    db.close();
  }
  await phone.request('logs', { mood: 'happy' }, 422, 'POST', { 'x-herspace-client': 'current' });
  await phone.request('logs', { mood: 'happy' }, 422, 'POST', headers('mismatched'));
  await phone.request('logs', body, 422, 'POST', headers('other-key'));
  await post(phone, event('future-log', { occurredAt: '2030-01-01T00:00:00Z' }), 422);
  await post(phone, event('zone-unknown', { timeZone: 'World/Unknown' }), 422);
  expect(await phone.request('logs', { mood: 'happy' })).toMatchObject({
    receipt: { clientEventId: null },
  });
});
it('normalizes symptom sets, scopes receipts per owner and replays period, care and reminder actions', async () => {
  const { app, phone, path } = await setup();
  const report = event('owner-log', { pain_level: 7, symptoms: ['cramps', 'fatigue'] });
  const a = stored.parse(await post(phone, report));
  expect(
    stored.parse(await post(phone, { ...report, symptoms: ['fatigue', 'cramps', 'cramps'] })).log
      .id,
  ).toBe(a.log.id);
  const other = await app.client().pair('Different phone', 'june');
  expect(stored.parse(await post(other, { ...report, pain_level: 5 })).log.id).not.toBe(a.log.id);
  const period = event('first-period', { start_date: '2026-12-27', flow_intensity: 'medium' });
  await post(phone, period, 200, 'periods');
  expect(await post(phone, period, 200, 'periods')).toMatchObject({ receipt: { replayed: true } });
  const session = event('start-care', {
    action: 'start',
    activity_id: 'heat-wrap',
    pain_before: 7,
  });
  const result = z
    .object({ session: z.object({ id: z.string() }) })
    .parse(await post(phone, session, 200, 'relief/sessions'));
  expect(await post(phone, session, 200, 'relief/sessions')).toMatchObject(result);
  const completed = event('end-care', {
    action: 'complete',
    id: result.session.id,
    pain_after: 4,
    helped: 1,
  });
  await post(phone, completed, 200, 'relief/sessions');
  expect(await post(phone, completed, 200, 'relief/sessions')).toMatchObject({
    receipt: { replayed: true },
  });
  const db = new DatabaseSync(path);
  try {
    const reminder = db.prepare("SELECT id FROM reminders WHERE kind='relief_checkin'").get();
    const route = 'reminders/' + encodeURIComponent(String(reminder?.id)) + '/ack';
    const snooze = event('snooze-once', { snoozeMinutes: 30 });
    const first = await post(phone, snooze, 200, route);
    app.advance(60000);
    expect(await post(phone, snooze, 200, route)).toEqual(first);
    expect(db.prepare('SELECT count(*) n FROM relief_sessions').get()?.n).toBe(1);
  } finally {
    db.close();
  }
});

function legacy() {
  const dir = mkdtempSync(join(tmpdir(), 'herspace-migration-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'existing.db');
  const db = new DatabaseSync(path);
  db.exec(initialSchema + 'PRAGMA user_version=1;');
  const store = repositories(db);
  store.profiles.create(profile);
  store.periods.create(period);
  store.logs.create(log);
  store.sessions.create(session);
  store.conversations.create(conversation);
  store.records.create(record);
  store.reminders.create(reminder);
  store.traces.create(trace);
  db.close();
  return path;
}
it('retains all eight original tables and rolls back a migration interrupted after several DDL writes', () => {
  const path = legacy();
  let db = new DatabaseSync(path);
  db.exec('CREATE TABLE provider_jobs (collision INTEGER)');
  db.close();
  expect(() => openDatabase(path)).toThrow(/already exists/);
  db = new DatabaseSync(path);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE name='entry_sources' OR name='consent_events'")
      .all(),
  ).toEqual([]);
  expect(repositories(db).logs.get(log.id)).toEqual(log);
  db.exec('DROP TABLE provider_jobs');
  db.close();
  db = openDatabase(path);
  try {
    const expected = {
      profiles: {
        ...profile,
        tracking_preference: null,
        cycle_confirmed_at: null,
        cycle_hold: null,
      },
      periods: period,
      logs: { ...log, pregnancy_context: null, declined_json: [], cravings: null },
      sessions: session,
      conversations: conversation,
      records: record,
      reminders: reminder,
      traces: trace,
    };
    const store = repositories(db);
    for (const name of Object.keys(expected) as (keyof typeof expected)[])
      expect(store[name].list()).toEqual([expected[name]]);
    expect(db.prepare("SELECT count(*) n FROM entry_sources WHERE origin='legacy'").get()?.n).toBe(
      5,
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});

async function provider(fetchImpl: typeof fetch) {
  const db = openDatabase(':memory:');
  cleanups.push(() => db.close());
  const runtime = createRuntime({
    db,
    config: loadConfig({
      HERSPACE_CONNECTOR_MODE: 'live',
      HERSPACE_SURFACE: 'personal',
      HERSPACE_PINECONE_CONN_ID: 'memory1',
    }),
    fetchImpl,
    clock: () => new Date(now),
    gate: {
      environment: 'one',
      scheduler: () => false,
      authorize: () => {
        throw new Error('HTTP disabled');
      },
      providers: {
        pinecone: {
          environment: 'one',
          connection: 'memory1',
          version: 1,
          retention: 'Fixture',
          removal: 'Fixture',
        },
      },
    },
  });
  const scope = await runtime.forProfile('owner');
  scope.consent.decide('memory', true, 1);
  return scope;
}
const captured = {
  clientEventId: 'authorized-report',
  timeZone: 'UTC',
  occurredAt: now,
  origin: 'web' as const,
};
function readback(init: RequestInit | undefined, namespace = 'user:one') {
  const data = z
    .object({ documents: z.array(z.object({ _id: z.uuid() }).passthrough()).length(1) })
    .parse(JSON.parse(String(init?.body)));
  const doc = data.documents[0]!;
  return Response.json({ namespace, documents: { [doc._id]: doc } });
}
it('reports a saved entry while the single authorized transfer is still in flight', async () => {
  const called = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<Response>();
  const reading = Promise.withResolvers<void>();
  const fetched = Promise.withResolvers<Response>();
  const fetchImpl = vi.fn<typeof fetch>((url) => {
    if (String(url).endsWith('/documents/fetch')) {
      reading.resolve();
      return fetched.promise;
    }
    called.resolve();
    return delivery.promise;
  });
  const scope = await provider(fetchImpl);
  const request = { pain_level: 7 };
  const first = saveLog(scope, request, captured);
  await called.promise;
  try {
    const replay = await saveLog(scope, request, captured);
    expect(scope.consent.list().find((x) => x.purpose === 'memory')).toMatchObject({
      permission: 'allowed',
      availability: 'configured',
      latestJob: {
        kind: 'memory-write',
        stage: 'sending',
        destinationState: 'pending',
        retryEligible: false,
        revision: 1,
      },
      recentRequest: { stage: 'sending', destinationState: 'pending' },
    });
    expect(replay).toMatchObject({
      receipt: { replayed: true },
      memorySynced: false,
      memoryStatus: 'sending',
    });
    expect(scope.store.logs.list()).toHaveLength(1);
    expect(scope.store.reminders.list({ kind: 'relief_checkin' })).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  } finally {
    delivery.resolve(Response.json({ upserted_count: 1 }));
  }
  await reading.promise;
  try {
    expect(scope.consent.list().find((x) => x.purpose === 'memory')).toMatchObject({
      latestJob: { stage: 'sending', destinationState: 'accepted' },
      recentRequest: { stage: 'sending' },
    });
    expect(scope.db.prepare('SELECT count(*) n FROM memory_sources').get()?.n).toBe(0);
    expect(
      fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/documents/upsert')),
    ).toHaveLength(1);
  } finally {
    fetched.resolve(readback(fetchImpl.mock.calls[0]?.[1]));
  }
  const result = await first;
  expect(scope.consent.list().find((x) => x.purpose === 'memory')).toMatchObject({
    latestJob: { stage: 'complete', destinationState: 'confirmed' },
    recentRequest: { stage: 'response', destinationState: 'response' },
  });
  expect(result.memorySynced).toBe(true);
  expect(await saveLog(scope, request, captured)).toMatchObject({
    log: result.log,
    memorySynced: true,
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(
    fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/documents/upsert')),
  ).toHaveLength(1);
  expect(
    fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/documents/fetch')),
  ).toHaveLength(1);
});
it('recovers an unknown outcome by fetching its specific revision before any repeat transfer', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('disconnected after commit'));
  const scope = await provider(fetchImpl);
  const body = { pain_level: 7 };
  const first = await saveLog(scope, body, captured);
  const id = first.log.id;
  expect(first).toMatchObject({ memorySynced: false, memoryStatus: 'uncertain' });
  const activity = () => scope.consent.list().find((x) => x.purpose === 'memory')!;
  const before = scope.store.logs.get(id);
  const opaque = activity().latestJob!;
  expect(opaque).toMatchObject({
    stage: 'uncertain',
    destinationState: 'unknown',
    attempts: 1,
    retryEligible: false,
    recipient: 'Pinecone',
  });
  expect(z.uuid().parse(opaque.reference)).not.toBe(opaque.id);
  expect(scope.consent.inspectOperation(opaque.id)).toMatchObject({
    ...opaque,
    affectedRecord: id,
  });
  expect(JSON.stringify(opaque)).not.toContain(id);
  expect(JSON.stringify(activity())).not.toMatch(
    /memory1|pain_level|documents\/upsert|one\b.*Pinecone.*user:/,
  );
  expect((await saveLog(scope, body, captured)).receipt.replayed).toBe(true);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockResolvedValueOnce(readback(fetchImpl.mock.calls[0]?.[1]));
  const later = { ...scope, now: new Date(Date.parse(now) + 30000) };
  await drainMemory(later);
  expect(activity().latestJob).toMatchObject({
    id: opaque.id,
    reference: opaque.reference,
    stage: 'complete',
    destinationState: 'confirmed',
    attempts: 2,
    retryEligible: false,
  });
  expect(scope.store.logs.get(id)).toEqual(before);
  expect(await saveLog(later, body, captured)).toMatchObject({
    memorySynced: true,
    memoryStatus: 'complete',
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(String(fetchImpl.mock.calls[1]?.[0])).toContain('/documents/fetch');
  expect(scope.store.logs.list()).toHaveLength(1);
  expect(scope.store.reminders.list({ kind: 'relief_checkin' })).toHaveLength(1);
  expect(scope.db.prepare('SELECT count(*) total FROM provider_jobs').get()?.total).toBe(1);
  expect(scope.db.prepare('SELECT count(*) total FROM write_receipts').get()?.total).toBe(1);
});
it.each(['missing', 'arrived', 'accepted', 'unreadable', 'withdrawn'] as const)(
  'reconciles an interrupted memory write before a bounded same-ID repair (%s)',
  async (state) => {
    const missing = () => Response.json({ namespace: 'user:one', documents: {} });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        state === 'accepted'
          ? Response.json({ upserted_count: 1 })
          : new Response(null, { status: 502 }),
      );
    if (state === 'accepted') fetchImpl.mockResolvedValueOnce(missing());
    const scope = await provider(fetchImpl);
    const { log, memoryStatus } = await saveLog(scope, { symptoms: ['cramps'] }, captured);
    expect(memoryStatus).toBe('uncertain');
    const sent = fetchImpl.mock.calls[0]?.[1];
    const due = (seconds: number) =>
      processMemory({ ...scope, now: new Date(Date.parse(now) + seconds * 1000) }, log.id);
    for (const seconds of [30, 150]) {
      fetchImpl.mockResolvedValueOnce(missing());
      expect(await due(seconds)).toBe('uncertain');
    }
    fetchImpl.mockImplementationOnce(async () => {
      if (state === 'withdrawn') scope.consent.decide('memory', false, 1);
      if (state === 'unreadable') return Response.json({ namespace: 'user:other', documents: {} });
      return state === 'arrived' ? readback(sent) : missing();
    });
    if (state === 'missing') {
      fetchImpl.mockResolvedValueOnce(Response.json({ upserted_count: 1 }));
      fetchImpl.mockResolvedValueOnce(readback(sent));
    }
    const result = await due(270);
    const uploads = fetchImpl.mock.calls.filter(([url]) =>
      String(url).endsWith('/documents/upsert'),
    );
    expect(uploads).toHaveLength(state === 'missing' ? 2 : 1);
    if (state === 'missing') expect(uploads[1]?.[1]?.body).toEqual(sent?.body);
    expect(result).toBe(
      state === 'withdrawn'
        ? 'cancelled'
        : state === 'missing' || state === 'arrived'
          ? 'complete'
          : 'uncertain',
    );
    expect(scope.store.logs.list()).toHaveLength(1);
  },
);
it('commits the primary write, receipt and provider job atomically and cancels pending work after withdrawal', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  const scope = await provider(fetchImpl);
  scope.db.exec(
    "CREATE TRIGGER fail_job BEFORE INSERT ON provider_jobs BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
  );
  await expect(saveLog(scope, { pain_level: 7 }, captured)).rejects.toThrow('simulated failure');
  for (const table of [
    'provider_jobs',
    'write_receipts',
    'entry_sources',
    'daily_logs',
    'reminders',
  ])
    expect(scope.db.prepare('SELECT COUNT(*) n FROM ' + table).get()?.n).toBe(0);
  scope.db.exec('DROP TRIGGER fail_job');
  const first = await saveLog(scope, { pain_level: 7 }, captured);
  expect(first.memoryStatus).toBe('retry');
  scope.consent.decide('memory', false, 1);
  scope.consent.decide('memory', true, 1);
  const later = { ...scope, now: new Date(Date.parse(now) + 60000) };
  expect(await processMemory(later, first.log.id)).toBe('cancelled');
  await drainMemory(later);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
it('bounds attempts and suppresses a retry on permanent failure or source removal', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValue(new Response(null, { status: 429 }));
  const scope = await provider(fetchImpl);
  const first = await saveLog(scope, { mood: 'happy' }, captured);
  expect(first.memoryStatus).toBe('failed');
  const second = await saveLog(
    scope,
    { mood: 'calm' },
    { ...captured, clientEventId: 'another-event' },
  );
  const removed = await saveLog(
    scope,
    { mood: 'calm' },
    { ...captured, clientEventId: 'removed-event' },
  );
  scope.db
    .prepare('UPDATE entry_sources SET removed_at=? WHERE source_id=?')
    .run(now, removed.log.id);
  for (const delay of [31000, 152000, 360000, 650000])
    await drainMemory({ ...scope, now: new Date(Date.parse(now) + delay) });
  expect(await processMemory(scope, second.log.id)).toBe('failed');
  expect(
    await processMemory({ ...scope, now: new Date(Date.parse(now) + 500000) }, removed.log.id),
  ).toBe('cancelled');
  expect(fetchImpl).toHaveBeenCalledTimes(5);
});

it('retains preexisting jobs without inventing earlier receipts and rolls back a blocked evidence upgrade', () => {
  const path = legacy();
  let db = openDatabase(path);
  db.exec(`
   ${removeTrackingColumns}
   DROP TABLE safety_notices;ALTER TABLE daily_logs DROP COLUMN declined_json;ALTER TABLE daily_logs DROP COLUMN cravings; ALTER TABLE pregnancies DROP COLUMN content_locale; DROP TABLE care_timers;DROP TABLE pattern_sources;DROP TABLE pattern_choices;DROP TABLE box_sources;DROP TABLE box_sections;DROP TABLE box_locations;DROP TABLE report_documents;DROP TABLE brief_previews;DROP TABLE brief_selections;DROP TABLE appointments;DROP TABLE box_brief_parts;DROP TABLE memory_copies;DROP TABLE conversation_evidence;DROP TABLE cleanup_bindings;DROP TRIGGER retract_choice;DROP TABLE conversation_choices;DROP TRIGGER retire_reply;DROP TABLE turn_reviews;DROP TABLE device_occurrences;DROP TABLE schedule_occurrences;DROP TABLE inbox_actions;DROP TABLE inbox_items;DROP TABLE inbox_preferences;DROP INDEX requests_by_permission;ALTER TABLE consent_events DROP COLUMN terms_json;DROP TABLE audit_events;
   DROP TABLE wake_policy;
   DROP TABLE wake_runs;
   DROP TABLE preparations;
   DROP TABLE provider_requests;
   DROP INDEX operation_id;
   DROP INDEX latest_job;
   ALTER TABLE provider_jobs DROP COLUMN operation_id;
   ALTER TABLE provider_jobs DROP COLUMN support_reference;
   ALTER TABLE provider_jobs DROP COLUMN evidence;
   ALTER TABLE provider_jobs DROP COLUMN updated_at;
   PRAGMA user_version=9;
   CREATE TABLE provider_requests(collision INTEGER);
 `);
  db.prepare(
    "INSERT INTO provider_jobs(profile_id,source_id,revision,destination,grant_id,status)VALUES(?,?,1,'memory',1,'complete')",
  ).run(profile.id, log.id);
  db.close();
  expect(() => openDatabase(path)).toThrow(/already exists/);
  db = new DatabaseSync(path);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(9);
  expect(db.prepare('SELECT * FROM provider_jobs').get()).not.toHaveProperty('operation_id');
  expect(repositories(db).logs.get(log.id)).toEqual(log);
  db.exec('DROP TABLE provider_requests');
  db.close();
  db = openDatabase(path);
  const job = db.prepare('SELECT * FROM provider_jobs').get()!;
  expect(z.uuid().parse(job.operation_id)).not.toBe(z.uuid().parse(job.support_reference));
  expect(job).toMatchObject({
    source_id: log.id,
    evidence: null,
    updated_at: null,
    status: 'complete',
  });
  db.close();
  db = openDatabase(path);
  expect(db.prepare('SELECT * FROM provider_jobs').get()).toEqual(job);
  expect(repositories(db).logs.get(log.id)).toEqual({
    ...log,
    pregnancy_context: null,
    declined_json: [],
    cravings: null,
  });
  db.close();
});
