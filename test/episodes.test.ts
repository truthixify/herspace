import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { accessFixture } from './access-fixture.js';
import { log, profile, now, period } from './fixtures.js';
import { initialSchema, openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { runSchedulerTick } from '../src/domain/scheduler.js';
import { addDays } from '../src/domain/dates.js';
import { EventBus } from '../src/domain/events.js';
import { contextFor } from '../src/agent/context.js';
import { buildVisitBrief } from '../src/vault/visit-brief.js';

const closes: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
const episode = z
  .object({
    episode: z.object({
      id: z.uuid(),
      revision: z.number(),
      status: z.enum(['active', 'paused', 'ended']),
      lmp_date: z.iso.date().nullable(),
      due_date: z.iso.date().nullable(),
      end_date: z.iso.date().nullable(),
      outcome: z.enum(['birth', 'loss', 'other']).nullable(),
      support: z.enum(['quiet', 'recovery', 'postpartum']),
    }),
    scheduleRevision: z.number(),
    trackingStatus: z.string(),
    reminders: z.array(z.object({ id: z.string(), kind: z.string() })),
    care: z.array(
      z.object({
        id: z.string(),
        trimestersAllowed: z.array(z.number()),
        pregnancySafe: z.boolean(),
      }),
    ),
    kicksToday: z.number(),
  })
  .loose();
type State = z.infer<typeof episode>;
const today = now.slice(0, 10);
async function setup() {
  const app = await accessFixture();
  closes.push(app.close);
  const phone = await app.client().pair();
  await phone.request(
    'profile',
    { timezone: 'UTC', last_period_start: '2026-11-30' },
    200,
    'PATCH',
  );
  const path = join(app.directory, 'spaces', phone.scope + '.db');
  function open() {
    const db = openDatabase(path);
    closes.push(() => db.close());
    return db;
  }
  function post(route: string, data: object = {}, status = 200, id: string = randomUUID()) {
    return phone.request(
      route,
      { ...data, clientEventId: id, timeZone: 'UTC', occurredAt: app.clock().toISOString() },
      status,
      'POST',
      { 'idempotency-key': id },
    );
  }
  async function begin(data: object = {}, id?: string) {
    return episode.parse(await post('pregnancies', data, 200, id));
  }
  function update(previous: State, data: object, code = 200) {
    return phone.request('pregnancies/' + previous.episode.id, data, code, 'PATCH', {
      'if-match': '"' + previous.episode.revision + '"',
    });
  }
  async function revise(previous: State, data: object) {
    return episode.parse(await update(previous, data));
  }
  return { phone, app, post, begin, revise, update, open };
}
it('leaves dates unknown, restricts care before ranking, prioritizes a due date and accepts corrected dates without inventing a new pregnancy', async () => {
  const { begin, revise, post, update, phone } = await setup();
  const first = await begin({}, 'start-once');
  expect(first).toMatchObject({
    trackingStatus: 'undated',
    pregnancy: null,
    cycle: null,
    remindersEnabled: false,
    episode: { lmp_date: null, due_date: null },
  });
  expect(first.care.length).toBeGreaterThan(0);
  expect(first.care.every((a) => a.pregnancySafe && a.trimestersAllowed.length === 3)).toBe(true);
  expect(await begin({}, 'start-once')).toMatchObject({
    episode: first.episode,
    receipt: { replayed: true },
  });
  await post('pregnancies', {}, 409);
  await phone.request('profile', { mode: 'cycle' }, 409, 'PATCH');
  await post(
    'relief/sessions',
    { action: 'start', activity_id: 'heat-wrap', pain_before: 1, episodeId: first.episode.id },
    400,
  );
  const corrected = await revise(first, {
    action: 'dates',
    lmpDate: '2026-10-01',
    dueDate: '2027-05-28',
  });
  expect(corrected).toMatchObject({
    trackingStatus: 'active',
    pregnancy: { gestationalWeeks: 18, remainderDays: 3, estimatedDueDate: '2027-05-28' },
    episode: { id: first.episode.id, revision: 2 },
  });
  await update(first, { action: 'end' }, 412);
  await update(corrected, { action: 'dates', lmpDate: '2027-01-01' }, 422);
  const earlier = await revise(corrected, { action: 'dates', lmpDate: '2026-08-14' });
  expect(earlier).toMatchObject({
    pregnancy: { gestationalWeeks: 19 },
    episode: { due_date: null, id: first.episode.id },
  });
  expect(earlier.scheduleRevision).toBeGreaterThan(corrected.scheduleRevision);
  expect(await revise(earlier, { action: 'dates' })).toMatchObject({
    trackingStatus: 'undated',
    pregnancy: null,
  });
});
it.each([
  [0, 0],
  [287, 41],
  [294, 42],
  [300, 42],
  [301, null],
  [339, null],
])('handles gestational day %d without permanently showing the last week', async (days, week) => {
  const { begin, open, app, phone } = await setup();
  const value = await begin({
    dueDate: addDays(today, 280 - days),
    reminders: true,
    prenatal: true,
  });
  const db = open(),
    store = repositories(db);
  const due = runSchedulerTick(app.clock(), db, new EventBus(), 'owner');
  if (week !== null) {
    expect(value.pregnancy).toMatchObject({ gestationalWeeks: week, remainderDays: days % 7 });
    expect(due.some((r) => r.kind === 'appointment_prep')).toBe(true);
  } else {
    expect(value).toMatchObject({
      trackingStatus: 'beyond-range',
      pregnancy: null,
      cycle: null,
      remindersEnabled: false,
      episode: { outcome: null, end_date: null },
      suggestions: [],
    });
    expect(value.trackingPrompt).toMatch(/review your dates/i);
    expect(due).toEqual([]);
    const reply = await phone.request('companion/chat', { text: 'How many weeks?' });
    expect(JSON.stringify(reply)).not.toMatch(/week 42|congratulat|welcome to/i);
    expect(reply).toMatchObject({ suggestedActivities: [], memoryCitations: [] });
    const brief = await buildVisitBrief(store, store.profiles.get('owner')!, app.clock());
    expect(brief.markdown).not.toMatch(/week 42|congratulat/i);
    expect(brief.markdown).toContain('Review the estimated dates');
  }
});
it('stops delivered, snoozed and future prompts, and invalidates obsolete activities on pause and correction', async () => {
  const { begin, open, app, phone, post, revise } = await setup();
  const first = await begin({ lmpDate: '2026-08-21', reminders: true, prenatal: true });
  const db = open(),
    store = repositories(db);
  const tick = () => runSchedulerTick(app.clock(), db, new EventBus(), 'owner');
  const initial = tick();
  expect(initial.map((i) => i.kind)).toContain('prenatal_vitamin');
  const week = initial.find((i) => i.kind === 'appointment_prep')!;
  expect(week.title).toContain('week 18');
  const corrected = await revise(first, { action: 'dates', lmpDate: '2026-08-14' });
  expect(corrected.reminders).toEqual([]);
  expect(store.reminders.get(week.id)?.status).toBe('acknowledged');
  const next = tick().find((i) => i.kind === 'appointment_prep')!;
  expect(next.title).toContain('week 19');
  await post('reminders/' + encodeURIComponent(next.id) + '/ack', { snoozeMinutes: 30 });
  const episodeId = first.episode.id;
  await post('logs', { episodeId, pain_level: 7 });
  const { session } = z.object({ session: z.object({ id: z.uuid() }) }).parse(
    await post('relief/sessions', {
      episodeId,
      action: 'start',
      activity_id: 'slow-breath',
      pain_before: 5,
    }),
  );
  const paused = await revise(corrected, { action: 'pause' });
  expect(paused).toMatchObject({
    trackingStatus: 'paused',
    pregnancy: null,
    cycle: null,
    reminders: [],
    suggestions: [],
    currentOrRecentPregnancy: true,
  });
  expect(paused.care.every((a) => a.pregnancySafe && a.trimestersAllowed.length === 3)).toBe(true);
  expect(store.reminders.list().every((r) => r.status === 'acknowledged')).toBe(true);
  await post(
    'relief/sessions',
    { action: 'complete', id: session.id, pain_after: 1, helped: 1, episodeId },
    409,
  );
  await post('logs', { episodeId, fetal_kicks: 1 }, 400);
  expect(await post('logs', { episodeId, symptoms: ['reduced_fetal_movement'] })).toMatchObject({
    safetyLevel: 'urgent',
  });
  app.advance(7200000);
  expect(tick()).toEqual([]);
  await phone.request('companion/chat', { text: 'How many weeks?' }, 409);
  const alert = z
    .object({ safetyNotice: z.object({ id: z.uuid(), action: z.literal('maternity') }) })
    .parse(await phone.request('state'));
  expect(await phone.request('safety/read', { id: alert.safetyNotice.id })).toMatchObject({
    read: true,
  });
  expect(await phone.request('state')).toMatchObject({
    trackingStatus: 'paused',
    safetyNotice: null,
    reminders: [],
  });
  expect(await phone.request('companion/chat', { text: 'How many weeks?' })).toMatchObject({
    suggestedActivities: [],
    memoryCitations: [],
    replyText: expect.stringMatching(/paused/),
  });
  const resumed = await revise(paused, { action: 'resume' });
  expect(resumed).toMatchObject({
    trackingStatus: 'active',
    remindersEnabled: false,
    pregnancy: { gestationalWeeks: 19 },
  });
  expect(tick()).toEqual([]);
  await revise(resumed, { action: 'preferences', reminders: true });
  const enabled = tick().map((r) => r.kind);
  expect(enabled).toContain('appointment_prep');
  expect(enabled).not.toContain('prenatal_vitamin');
});
it.each(['birth', 'loss', 'other', undefined])(
  'retains history and safety for an optional %s outcome without inferring dates or turning reminders back on',
  async (outcome) => {
    const { begin, post, app, phone, revise, open } = await setup();
    const first = await begin({ dueDate: today, reminders: true });
    const log = await post('logs', { episodeId: first.episode.id, fetal_kicks: 3 });
    expect(log).toMatchObject({ log: { fetal_kicks: 3 } });
    const stopped = await revise(first, { action: 'end', outcome });
    expect(stopped).toMatchObject({
      trackingStatus: 'quiet',
      episode: { outcome: outcome ?? null, end_date: null, support: 'quiet' },
      pregnancy: null,
      cycle: null,
      reminders: [],
      kicksToday: 0,
      currentOrRecentPregnancy: true,
    });
    expect(JSON.stringify(stopped)).not.toMatch(/congratulat|welcome to week/i);
    await app.restart();
    expect(await phone.request('state')).toMatchObject({
      trackingStatus: 'quiet',
      currentOrRecentPregnancy: true,
    });
    expect(await post('logs', { free_text: 'My vision changed' })).toMatchObject({
      safetyLevel: 'urgent',
    });
    expect(await phone.request('companion/chat', { text: 'My vision changed' })).toMatchObject({
      safetyLevel: 'urgent',
    });
    const db = open();
    expect(
      db.prepare('SELECT count(*) n FROM entry_sources WHERE episode_id=?').get(first.episode.id)
        ?.n,
    ).toBe(1);
    const recovery = await revise(stopped, { action: 'support', support: 'recovery' });
    expect(recovery).toMatchObject({
      trackingStatus: 'recovery',
      episode: { outcome: outcome ?? null, support: 'recovery' },
      cycle: null,
      remindersEnabled: false,
    });
    const cycle = await revise(recovery, { action: 'cycle' });
    expect(cycle).toMatchObject({
      trackingStatus: 'cycle',
      cycle: null,
      currentOrRecentPregnancy: true,
      remindersEnabled: false,
    });
    await post('periods', { start_date: today, flow_intensity: 'light' });
    expect(await phone.request('state')).toMatchObject({
      cycle: { cycleDay: 1 },
      remindersEnabled: false,
    });
  },
);
it('keeps clinical context through the year after a reported birth regardless of display preferences', async () => {
  const { begin, revise, open } = await setup();
  const ended = await revise(await begin({ dueDate: today }), {
    action: 'end',
    endDate: today,
    outcome: 'birth',
    support: 'postpartum',
  });
  expect(ended).toMatchObject({
    trackingStatus: 'recovery',
    episode: { support: 'postpartum', end_date: today },
  });
  await revise(ended, { action: 'cycle' });
  const store = repositories(open()),
    p = store.profiles.get('owner')!;
  expect(contextFor(store, p, new Date('2027-12-28T20:00:00Z')).currentOrRecentPregnancy).toBe(
    true,
  );
  expect(contextFor(store, p, new Date('2027-12-29T01:00:00Z')).currentOrRecentPregnancy).toBe(
    false,
  );
});
it('keeps retries and counts bound to their original pregnancy across multiple episodes and owners', async () => {
  const { begin, post, app, phone, revise, open, update } = await setup();
  const first = await begin({ dueDate: today, reminders: true });
  const db = open();
  const tick = () =>
    runSchedulerTick(app.clock(), db, new EventBus(), 'owner').find(
      (r) => r.kind === 'appointment_prep',
    )!;
  const previous = tick();
  const body = { episodeId: first.episode.id, fetal_kicks: 1 };
  await post('logs', body, 200, 'original-entry');
  await revise(first, { action: 'end' });
  const second = await begin({ dueDate: today, reminders: true });
  expect(second.episode.id).not.toBe(first.episode.id);
  expect(second.kicksToday).toBe(0);
  expect(tick().id).not.toBe(previous.id);
  await update(first, { action: 'pause' }, 404);
  await post('logs', body, 409, 'deferred-entry');
  await post('logs', { fetal_kicks: 1 }, 409, 'missing-episode');
  expect(await post('logs', body, 200, 'original-entry')).toMatchObject({
    receipt: { replayed: true },
  });
  await post('logs', { episodeId: second.episode.id, fetal_kicks: 1 }, 409, 'original-entry');
  await post('logs', { episodeId: second.episode.id, fetal_kicks: 2 });
  expect(await phone.request('state')).toMatchObject({ kicksToday: 2 });
  expect(
    db
      .prepare("SELECT episode_id FROM entry_sources WHERE kind='movement'")
      .all()
      .map((row) => row.episode_id)
      .sort(),
  ).toEqual([first.episode.id, second.episode.id].sort());
  const other = await app.client().pair('Other', 'june');
  await other.request('pregnancies/' + second.episode.id, { action: 'pause' }, 404, 'PATCH', {
    'if-match': '1',
  });
});
it('migrates active dates, preserves original observations, and creates exactly one stable episode', async () => {
  const app = await accessFixture();
  closes.push(app.close);
  const path = join(app.directory, 'old.db');
  let db = new DatabaseSync(path);
  db.exec(initialSchema + 'PRAGMA user_version=1;');
  const store = repositories(db);
  store.profiles.create({
    ...profile,
    mode: 'pregnancy',
    lmp_date: '2026-08-21',
    due_date: '2027-05-28',
  });
  store.periods.create(period);
  store.logs.create({ ...log, fetal_kicks: 4, log_date: today });
  db.close();
  db = openDatabase(path);
  const row = db.prepare('SELECT * FROM pregnancies').get()!;
  expect(row).toMatchObject({
    lmp_date: '2026-08-21',
    due_date: '2027-05-28',
    status: 'active',
    outcome: null,
    end_date: null,
  });
  expect(
    db.prepare("SELECT episode_id FROM entry_sources WHERE kind='period'").get()?.episode_id,
  ).toBeNull();
  db.close();
  db = openDatabase(path);
  closes.push(() => db.close());
  expect(db.prepare('SELECT * FROM pregnancies').all()).toEqual([row]);
  expect(
    contextFor(repositories(db), repositories(db).profiles.get(profile.id)!, new Date(now)),
  ).toMatchObject({ kicksToday: 4, pregnancy: { gestationalWeeks: 18 } });
});

it.each(['wellbeing', 'uncertain'] as const)(
  'omits cycle forecasts and previous starts from a %s overview',
  async (mode) => {
    const { open, app, post, phone } = await setup();
    if (mode === 'wellbeing')
      await phone.request('profile', { tracking_preference: 'wellbeing' }, 200, 'PATCH');
    else await post('logs', { pregnancy_context: 'uncertain', free_text: 'A long walk' });
    const store = repositories(open());
    const owner = store.profiles.get('owner')!;
    expect(owner.last_period_start).toBe('2026-11-30');
    const brief = await buildVisitBrief(store, owner, app.clock());
    expect(brief.sections[0]).toMatchObject({
      title: 'Tracking overview',
      lines: [
        'Cycle estimates are off.',
        mode === 'wellbeing' ? 'Everyday wellbeing.' : 'Period reminders paused.',
      ],
    });
    expect(JSON.stringify(brief.sections)).not.toMatch(
      /Recent starts|Estimated next start|Trimester|pregnancy dates|2026-11-30/i,
    );
  },
);
