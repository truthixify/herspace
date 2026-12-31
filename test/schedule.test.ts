import { get, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { afterEach, it, expect } from 'vitest';
import { accessFixture, type Client } from './access-fixture.js';
import { openDatabase } from '../src/storage/db.js';
import { repositories, schemas } from '../src/storage/repositories.js';
import { profile, now } from './fixtures.js';
import { reconcilePlan } from '../src/domain/reminder-plan.js';
import { lastSchedule, scheduleFor } from '../src/domain/schedule.js';
import { schedulePainCheck } from '../src/domain/scheduler.js';
import { log as initialLog } from './fixtures.js';
import { localTime } from '../src/domain/dates.js';
import { wallTime, outsideQuiet } from '../src/domain/wall-time.js';
import { EventBus } from '../src/domain/events.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const snapshot = z.object({
  revision: z.int().positive(),
  timeZone: z.string(),
  generatedAt: z.iso.datetime(),
  through: z.iso.datetime(),
  items: z.array(
    z.object({
      id: z.string(),
      kind: schemas.reminders.shape.kind,
      revision: z.int().positive(),
      status: z.enum(['scheduled', 'snoozed']),
      dueAt: z.iso.datetime(),
      display: z.string(),
      marker: z.uuid(),
      sourceRevision: z.int().positive(),
    }),
  ),
  cancelledIds: z.array(z.string()),
});
const state = z.object({ reminderSchedule: snapshot, reminders: z.array(schemas.reminders) });
const data = async (client: Client) => state.parse(await client.request('state'));
async function setup() {
  let target: string | null = null;
  const app = await accessFixture({ scheduler: async () => target });
  cleanup.push(app.close);
  const owner = await app.client().pair();
  target = owner.scope;
  const db = openDatabase(join(app.directory, 'spaces', target + '.db'));
  cleanup.push(() => db.close());
  const tick = () => app.client().request('cron/tick', {});
  const update = (values: object) => owner.request('profile', values, 200, 'PATCH');
  await update({ timezone: 'UTC' });
  const send = (route: string, fields: object, id: string = randomUUID()) =>
    owner.request(
      route,
      { timeZone: 'UTC', clientEventId: id, occurredAt: app.clock().toISOString(), ...fields },
      200,
      'POST',
      { 'idempotency-key': id },
    );
  const plan = async () => (await data(owner)).reminderSchedule;
  return { app, db, owner, tick, update, send, plan };
}

async function listen(client: Client) {
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      client.base() + '/api/events?schedule=1',
      { agent: false, headers: { cookie: client.cookie } },
      resolve,
    ).once('error', reject);
  });
  expect(answer.statusCode).toBe(200);
  answer.setEncoding('utf8');
  const reader = answer[Symbol.asyncIterator]();
  expect((await reader.next()).value).toContain('connected');
  let rest = '';
  return {
    stop: async () => {
      if (answer.closed) return;
      const closed = once(answer, 'close');
      answer.destroy();
      await closed;
    },
    async next(type: string) {
      for (;;) {
        const split = rest.indexOf('\n\n');
        if (split === -1) {
          const { value, done } = await reader.next();
          if (done) throw new Error('Stream ended before ' + type);
          rest += value;
          continue;
        }
        const frame = rest.slice(0, split);
        rest = rest.slice(split + 2);
        if (frame.startsWith('event: ' + type + '\n'))
          return z.record(z.string(), z.unknown()).parse(JSON.parse(frame.split('data: ')[1]!));
      }
    },
  };
}

it('commits a single future pain item for two event streams and distinguishes dispatch from display through a restart', async () => {
  const { app, owner, db, tick, send, plan } = await setup();
  const second = await app.client().pair('Laptop', 'iris', true);
  const initial = await plan();
  const clients = await Promise.all([listen(owner), listen(second)]);
  try {
    const write = () =>
      send('logs', { pain_level: 7, free_text: 'fictional private note' }, 'pain-capture');
    await write();
    const notices = await Promise.all(clients.map((c) => c.next('schedule_changed')));
    const current = await plan();
    for (const notice of notices)
      expect(notice).toEqual({
        type: 'schedule_changed',
        profileId: 'owner',
        revision: current.revision,
      });
    expect(lastSchedule(db, 'owner')).toEqual(current);
    expect(current.revision).toBeGreaterThan(initial.revision);
    expect(current.items.filter((i) => i.kind === 'relief_checkin')).toMatchObject([
      { status: 'scheduled', dueAt: '2026-12-28T14:00:00.000Z' },
    ]);
    expect(current.items.every((i) => i.display === 'You have a reminder.')).toBe(true);
    expect(JSON.stringify(current)).not.toContain('fictional');
    expect((await data(second)).reminders).toHaveLength(0);
    await write();
    await tick();
    await tick();
    expect(await plan()).toEqual(current);
    expect(
      await owner.request('reminders/applied', {
        revision: current.revision,
        permission: 'granted',
      }),
    ).toEqual({ revision: current.revision, permission: 'granted', deviceDelivery: 'unknown' });
    expect(
      await second.request('reminders/applied', {
        revision: current.revision,
        permission: 'denied',
      }),
    ).toMatchObject({ permission: 'denied' });
    expect(db.prepare('SELECT count(*) n FROM device_schedules').get()?.n).toBe(2);
  } finally {
    await Promise.all(clients.map((c) => c.stop()));
  }
  const before = await plan();
  await app.restart();
  expect(await plan()).toEqual(before);
  const id = before.items.find((i) => i.kind === 'relief_checkin')!.id;
  app.advance(7200000);
  const reconnect = await listen(second);
  try {
    await tick();
    const event = await reconnect.next('reminder_due');
    expect(event).toMatchObject({
      reminder: { id, status: 'delivered', delivered_at: '2026-12-28T14:00:00.000Z' },
    });
    expect(await tick()).toEqual({ delivered: 0 });
    const after = await data(owner);
    expect(after.reminders.filter((i) => i.kind === 'relief_checkin')).toHaveLength(1);
    expect(after.reminderSchedule.items.map((i) => i.id)).not.toContain(id);
    expect(after.reminderSchedule.cancelledIds).toContain(id);
    expect(after.reminderSchedule.revision).toBeGreaterThan(before.revision);
    await second.request(
      'reminders/applied',
      { revision: before.revision, permission: 'granted' },
      409,
    );
  } finally {
    await reconnect.stop();
  }
});

it('replaces a snoozed time, rejects stale snapshots, and reconciles cancellation and device revocation independently', async () => {
  const { app, owner, db, send, plan } = await setup();
  const other = await app.client().pair('Second phone', 'iris', true);
  await send('logs', { pain_level: 7 });
  const original = await plan();
  const item = original.items.find((i) => i.kind === 'relief_checkin')!;
  const baseline = reconcilePlan(null, owner.scope, original)!;
  expect(baseline.add).toEqual(original.items);
  expect(reconcilePlan(baseline.next, owner.scope, original)).toBeNull();
  const route = 'reminders/' + encodeURIComponent(item.id) + '/ack';
  await send(route, { snoozeMinutes: 45 });
  const snoozed = await plan();
  const update = reconcilePlan(baseline.next, owner.scope, snoozed)!;
  expect(update.cancelIds).toContain(item.id);
  expect(update.add).toMatchObject([
    { id: item.id, dueAt: '2026-12-28T12:45:00.000Z', status: 'snoozed' },
  ]);
  expect(update.add[0]!.revision).toBeGreaterThan(item.revision);
  expect(reconcilePlan(update.next, owner.scope, original)).toBeNull();
  await send(route, {});
  const after = (await data(other)).reminderSchedule;
  const cleared = reconcilePlan(update.next, owner.scope, after)!;
  expect(cleared.cancelIds).toContain(item.id);
  expect(cleared.add).toEqual([]);
  expect(reconcilePlan(cleared.next, owner.scope, snoozed)).toBeNull();
  const swap = reconcilePlan(cleared.next, 'other-owner', original)!;
  expect(swap.cancelIds).toEqual(expect.arrayContaining(cleared.next.items.map((i) => i.id)));
  expect(swap.add).toEqual(original.items);
  await owner.request('consents/memory', { version: 1, granted: true }, 200, 'PUT');
  const changed = await plan();
  expect(changed.revision).toBeGreaterThan(after.revision);
  await other.request('reminders/applied', { revision: changed.revision, permission: 'granted' });
  await owner.verify();
  await owner.request('devices/' + other.id, {}, 200, 'DELETE');
  await other.request('state', undefined, 401);
  expect(
    db.prepare('SELECT permission FROM device_schedules WHERE device_id=?').get(other.id)
      ?.permission,
  ).toBe('revoked');
  expect((await plan()).items).toEqual(changed.items);
});

it('gives seven days of routine, period and pregnancy reminders with immediate replacement and pause cancellations', async () => {
  const { owner, send, plan } = await setup();
  const schedule = await plan();
  expect(Date.parse(schedule.through) - Date.parse(schedule.generatedAt)).toBe(7 * 86400000);
  expect(schedule.items.filter((i) => i.kind === 'hydration')).toHaveLength(7);
  expect(schedule.items.filter((i) => i.kind === 'gentle_checkin')).toHaveLength(7);
  await send('periods', { start_date: '2026-12-06', flow_intensity: 'light' });
  const cycle = await plan();
  const period = cycle.items.find((i) => i.kind === 'period_upcoming')!;
  expect(period.dueAt).toBe('2027-01-01T07:00:00.000Z');
  const { episodeId } = z
    .object({ episodeId: z.uuid() })
    .parse(await send('pregnancies', { lmpDate: '2026-08-21', reminders: true, prenatal: true }));
  const active = await plan();
  expect(active.cancelledIds).toContain(period.id);
  expect(active.items.filter((i) => i.kind === 'prenatal_vitamin')).toHaveLength(7);
  const milestone = active.items.find((i) => i.kind === 'appointment_prep')!;
  expect(milestone.dueAt).toBe('2027-01-01T07:00:00.000Z');
  const edit = async (revision: number, data: object) =>
    state.parse(
      await owner.request('pregnancies/' + episodeId, data, 200, 'PATCH', {
        'if-match': String(revision),
      }),
    ).reminderSchedule;
  const changed = await edit(1, { action: 'dates', lmpDate: '2026-08-22' });
  expect(changed.cancelledIds).toContain(milestone.id);
  expect(changed.items.find((i) => i.kind === 'appointment_prep')?.dueAt).toBe(
    '2027-01-02T07:00:00.000Z',
  );
  const paused = await edit(2, { action: 'pause' });
  expect(paused.items).toEqual([]);
  expect(paused.cancelledIds).toEqual(expect.arrayContaining(changed.items.map((i) => i.id)));
  expect((await edit(3, { action: 'resume' })).items).toEqual([]);
});

it('honors overnight quiet hours, quiet-time edits and travel without moving an event to a new day', async () => {
  const { plan, send, app, update, owner } = await setup();
  const before = await plan();
  const hydration = before.items.find((i) => i.kind === 'hydration')!;
  await update({ timezone: 'America/New_York' });
  const travel = await plan();
  expect(travel.timeZone).toBe('America/New_York');
  expect(travel.items.find((i) => i.id === hydration.id)?.dueAt).toBe('2026-12-29T15:00:00.000Z');
  await update({ timezone: 'UTC' });
  app.advance(9 * 3600000);
  await send('logs', { pain_level: 7 });
  const night = await plan();
  const pain = night.items.find((i) => i.kind === 'relief_checkin')!;
  expect(pain.dueAt).toBe('2026-12-29T07:00:00.000Z');
  await update({ quiet_hours_end: '08:30' });
  expect((await plan()).items.find((i) => i.id === pain.id)?.dueAt).toBe(
    '2026-12-29T08:30:00.000Z',
  );
  expect(await owner.request('history?kind=log')).toMatchObject({
    items: [{ localDate: '2026-12-28', timeZone: 'UTC' }],
  });
});

it('skips stale, backdated and urgent follow-ups and retires a corrected source before it is due', async () => {
  const { send, owner, plan, tick } = await setup();
  await send('logs', { pain_level: 7, occurredAt: '2026-12-28T09:59:00.000Z' });
  await send('logs', { pain_level: 7, log_date: '2026-12-22' });
  await send('logs', { pain_level: 7, symptoms: ['chest_pain'] });
  expect(
    await owner.request('companion/chat', { text: '7/10 cramps and chest pain' }),
  ).toMatchObject({ safetyLevel: 'urgent' });
  await tick();
  expect((await plan()).items.filter((i) => i.kind === 'relief_checkin')).toEqual([]);
  const { safetyNotice } = z
    .object({ safetyNotice: z.object({ id: z.uuid() }) })
    .parse(await owner.request('state'));
  expect((await plan()).items).toEqual([]);
  expect(await owner.request('safety/read', { id: safetyNotice.id })).toMatchObject({ read: true });
  const log = z
    .object({ log: z.object({ id: z.string() }) })
    .parse(await send('logs', { pain_level: 7 }));
  const before = await plan();
  const original = before.items.find((i) => i.kind === 'relief_checkin')!;
  await owner.request('history/log/' + log.log.id, { pain_level: 3 }, 200, 'PATCH', {
    'if-match': '1',
  });
  await tick();
  const after = await plan();
  expect(after.items.find((i) => i.id === original.id)).toBeUndefined();
  expect(after.cancelledIds).toContain(original.id);
});

it('resolves both daylight-saving transitions, including the second quiet-hour pass, and emits only after durable changes', () => {
  const zone = 'America/New_York';
  expect(wallTime('2026-03-08', '02:30', zone)).toBe('2026-03-08T07:00:00.000Z');
  expect(wallTime('2026-11-01', '01:30', zone)).toBe('2026-11-01T05:30:00.000Z');
  expect(
    outsideQuiet(
      { ...profile, timezone: zone, quiet_hours_end: '01:30' },
      '2026-11-01T06:12:00.000Z',
    ),
  ).toBe('2026-11-01T06:30:00.000Z');
  const db = openDatabase(':memory:');
  cleanup.push(() => db.close());
  const store = repositories(db),
    bus = new EventBus();
  const owner = store.profiles.create({ ...profile, timezone: zone });
  const events: number[] = [];
  bus.subscribe(owner.id, (event) => {
    if (event.type !== 'schedule_changed') return;
    expect(db.isTransaction).toBe(false);
    expect(lastSchedule(db, owner.id)?.revision).toBe(event.revision);
    events.push(event.revision);
  });
  const spring = scheduleFor(store, owner, new Date('2026-03-07T12:00Z'), bus);
  expect(
    spring.items
      .filter((i) => i.kind === 'hydration')
      .slice(0, 2)
      .map((i) => i.dueAt),
  ).toEqual(['2026-03-07T15:00:00.000Z', '2026-03-08T14:00:00.000Z']);
  const fall = scheduleFor(store, owner, new Date('2026-10-31T12:00Z'), bus);
  expect(
    fall.items
      .filter((i) => i.kind === 'hydration')
      .slice(0, 2)
      .map((i) => i.dueAt),
  ).toEqual(['2026-10-31T14:00:00.000Z', '2026-11-01T15:00:00.000Z']);
  expect(events).toEqual([1, 2]);
  db.exec(
    "CREATE TRIGGER abort_change BEFORE UPDATE ON schedule_snapshots BEGIN SELECT RAISE(ABORT,'fault'); END",
  );
  expect(() => scheduleFor(store, owner, new Date(now), bus)).toThrow('fault');
  expect(events).toEqual([1, 2]);
  expect(lastSchedule(db, owner.id)).toEqual(fall);
});

it.each([
  ['2026-03-08T06:41:17.000Z', '2026-03-08T08:41:17.000Z', '04:41', '2026-03-08T14:00:00.000Z'],
  ['2026-11-01T04:41:17.000Z', '2026-11-01T06:41:17.000Z', '01:41', '2026-11-01T15:00:00.000Z'],
] as const)(
  'preserves elapsed time across the transition at %s while routines stay at ten',
  (at, elapsed, display, wall) => {
    const db = openDatabase(':memory:');
    cleanup.push(() => db.close());
    const store = repositories(db);
    const zone = 'America/New_York';
    const owner = store.profiles.create({
      ...profile,
      timezone: zone,
      quiet_hours_start: '00:00',
      quiet_hours_end: '00:00',
      last_period_start: null,
    });
    const start = new Date(at);
    const log = store.logs.create({
      ...initialLog,
      pain_level: 7,
      created_at: at,
      log_date: localTime(start, zone).date,
    });
    schedulePainCheck(store, owner.id, log.id, log.created_at);
    const bus = new EventBus();
    const snap = scheduleFor(store, owner, start, bus);
    const pain = snap.items.find((i) => i.kind === 'relief_checkin')!;
    expect(pain.dueAt).toBe(elapsed);
    expect(localTime(new Date(pain.dueAt), zone).time).toBe(display);
    expect(snap.items.find((i) => i.kind === 'hydration')?.dueAt).toBe(wall);
    expect(Date.parse(snap.through) - start.getTime()).toBe(168 * 3600000);
    const moved = scheduleFor(
      store,
      store.profiles.update(owner.id, { timezone: 'Asia/Kathmandu' }),
      start,
      bus,
    );
    expect(moved.items.find((i) => i.kind === 'relief_checkin')).toEqual(pain);
    expect(
      moved.items
        .filter((i) => i.kind === 'hydration')
        .every((i) => localTime(new Date(i.dueAt), 'Asia/Kathmandu').time === '10:00'),
    ).toBe(true);
  },
);
it('skips a repeating event moved to tomorrow and resolves a gap covering the entire active window', () => {
  const db = openDatabase(':memory:');
  cleanup.push(() => db.close());
  const store = repositories(db);
  const owner = store.profiles.create({
    ...profile,
    quiet_hours_start: '09:00',
    quiet_hours_end: '08:00',
  });
  expect(
    scheduleFor(store, owner, new Date(now), new EventBus()).items.filter(
      (i) => i.kind === 'gentle_checkin' || i.kind === 'hydration',
    ),
  ).toEqual([]);
  const zone = {
    ...owner,
    timezone: 'America/New_York',
    quiet_hours_start: '03:00',
    quiet_hours_end: '02:30',
  };
  expect(outsideQuiet(zone, '2026-03-08T06:59:00.000Z')).toBe('2026-03-09T06:30:00.000Z');
});

it.each(['scheduled', 'snoozed', 'delivered'])(
  'withdraws a %s follow-up when the tracking plan changes and keeps the source',
  async (status) => {
    const { app, db, send, owner, plan, update, tick } = await setup();
    const occurredAt = app.clock().toISOString();
    await send('logs', { pain_level: 7 });
    const prior = (await plan()).items.find((item) => item.kind === 'relief_checkin')!;
    expect(prior).toBeDefined();
    if (status === 'snoozed')
      await send('reminders/' + encodeURIComponent(prior.id) + '/ack', { snoozeMinutes: 45 });
    if (status === 'delivered') {
      app.advance(7200000);
      await tick();
      expect((await data(owner)).reminders.some((item) => item.id === prior.id)).toBe(true);
    }
    expect(db.prepare('SELECT status FROM reminders WHERE id=?').get(prior.id)?.status).toBe(
      status,
    );
    app.advance(1000);
    await update({ tracking_preference: 'wellbeing' });
    const changed = await data(owner);
    expect(changed.reminders.some((item) => item.id === prior.id)).toBe(false);
    expect(changed.reminderSchedule.items.some((item) => item.id === prior.id)).toBe(false);
    if (status !== 'delivered') expect(changed.reminderSchedule.cancelledIds).toContain(prior.id);
    await update({ tracking_preference: 'cycle' });
    await send('logs', { pain_level: 7, occurredAt });
    expect((await plan()).items.filter((item) => item.kind === 'relief_checkin')).toHaveLength(0);
    expect(db.prepare('SELECT count(*) n FROM daily_logs').get()?.n).toBe(2);
    await send('logs', { pain_level: 7 });
    const followUps = (await plan()).items.filter((item) => item.kind === 'relief_checkin');
    expect(followUps).toHaveLength(1);
    expect(followUps[0]!.id).not.toBe(prior.id);
  },
);

it('does not revive a follow-up superseded by urgent guidance after the user acknowledges it', async () => {
  const { send, owner, plan, tick } = await setup();
  await send('logs', { pain_level: 7 });
  const pending = (await plan()).items.find((i) => i.kind === 'relief_checkin')!;
  expect(pending).toBeDefined();
  await send('logs', { symptoms: ['chest_pain'] });
  const { safetyNotice } = z
    .object({ safetyNotice: z.object({ id: z.uuid() }) })
    .parse(await owner.request('state'));
  expect((await plan()).cancelledIds).toContain(pending.id);
  await owner.request('safety/read', { id: safetyNotice.id });
  await tick();
  expect((await plan()).items.find((i) => i.id === pending.id)).toBeUndefined();
});
it('expires a delivered morning routine at the evening boundary and rejects a late snooze', async () => {
  const { app, owner, tick } = await setup();
  await tick();
  const row = (await data(owner)).reminders.find((i) => i.kind === 'hydration')!;
  expect(row).toBeDefined();
  app.advance(6 * 3600000);
  expect((await data(owner)).reminders.map((r) => r.id)).not.toContain(row.id);
  const id = randomUUID();
  await owner.request(
    'reminders/' + encodeURIComponent(row.id) + '/ack',
    {
      clientEventId: id,
      occurredAt: app.clock().toISOString(),
      timeZone: 'UTC',
      snoozeMinutes: 15,
    },
    409,
    'POST',
    { 'idempotency-key': id },
  );
});

it('allows only the originally registered device to finish an eligible delivery across the due boundary', async () => {
  const { app, owner, send, plan, tick } = await setup();
  const peer = await app.client().pair('Other', 'iris', true);
  await send('logs', { pain_level: 7 }, 'bound-due-source');
  const current = await plan();
  const due = current.items.find((i) => i.kind === 'relief_checkin')!;
  await owner.request('reminders/applied', {
    revision: current.revision,
    permission: 'granted',
    registered: [due.marker],
  });
  const dueFor = async (client: Client) => {
    const result = z
      .object({
        reminderSchedule: z.object({
          inFlight: z
            .array(
              z.strictObject({
                marker: z.uuid(),
                kind: z.string(),
                expiresAt: z.iso.datetime(),
              }),
            )
            .optional()
            .default([]),
        }),
      })
      .parse(await client.request('state'));
    return result.reminderSchedule.inFlight;
  };
  expect(await dueFor(owner)).toEqual([]);
  app.advance(7200000);
  expect(await dueFor(peer)).toEqual([]);
  const list = await dueFor(owner);
  expect(list).toMatchObject([{ marker: due.marker, kind: due.kind }]);
  expect(Date.parse(list[0]!.expiresAt)).toBeGreaterThan(app.clock().getTime());
  await tick();
  const next = await plan();
  await owner.request('reminders/applied', {
    revision: next.revision,
    permission: 'granted',
    registered: [],
  });
  expect(await dueFor(owner)).toEqual(list);
  expect(await dueFor(peer)).toEqual([]);
  await send('reminders/' + encodeURIComponent(due.id) + '/ack', {});
  expect(await dueFor(owner)).toEqual([]);
});

it('retains a due care alert only for its controlling device until completion or expiry', async () => {
  const { app, owner, send } = await setup();
  const peer = await app.client().pair('Other', 'iris', true);
  const start = z
    .object({ timer: z.object({ id: z.uuid(), revision: z.int() }) })
    .parse(await send('relief/sessions', { action: 'start', activity_id: 'slow-breath' }));
  const read = async (client: Client) =>
    z
      .object({
        reminderSchedule: z.object({
          revision: z.int(),
          items: z.array(z.object({ marker: z.uuid(), kind: z.string(), dueAt: z.iso.datetime() })),
          inFlight: z.array(
            z.strictObject({ marker: z.uuid(), kind: z.string(), expiresAt: z.iso.datetime() }),
          ),
        }),
      })
      .parse(await client.request('state')).reminderSchedule;
  const plan = await read(owner);
  const timer = plan.items.find((i) => i.kind === 'care_timer')!;
  expect(timer).toBeDefined();
  await owner.request('reminders/applied', {
    revision: plan.revision,
    permission: 'granted',
    registered: [timer.marker],
  });
  app.advance(Date.parse(timer.dueAt) - app.clock().getTime());
  expect((await read(peer)).inFlight).toEqual([]);
  expect((await read(owner)).inFlight).toEqual([
    {
      marker: timer.marker,
      kind: 'care_timer',
      expiresAt: new Date(Date.parse(timer.dueAt) + 3600000).toISOString(),
    },
  ]);
  await send('relief/sessions', { action: 'complete', ...start.timer });
  expect((await read(owner)).inFlight).toEqual([]);
});
