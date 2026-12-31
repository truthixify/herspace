import { CareClock, type CareTimer } from '../www/src/careClock.js';
import { it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createTimers, readTimer, progress, suspendCare } from '../src/storage/care.js';
import { initialSchema } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { outcomeMemory } from '../src/agent/memory.js';
import { recommendReliefActivities } from '../src/domain/relief-catalog.js';
import { confirmedCare } from '../www/src/logReceipt.js';
import { profile, session, now } from './fixtures.js';
import { evaluateClinicalSafety } from '../src/domain/safety-rules.js';

it('migrates the last unfinished timer without assigning a device, inventing feedback or deleting older history', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(initialSchema);
    const store = repositories(db);
    store.profiles.create(profile);
    store.sessions.create(session);
    const unfinished = {
      ...session,
      id: 'older',
      completed_at: null,
      helped: null,
      pain_after: null,
      notes: 'Earlier note',
    };
    store.sessions.create(unfinished);
    store.sessions.create({ ...unfinished, id: 'newer', started_at: now });
    createTimers(db);
    expect(readTimer(db, profile.id)).toMatchObject({
      state: 'paused',
      device_id: null,
      elapsed_ms: 0,
      session_id: 'newer',
    });
    expect(store.sessions.get('older')).toEqual(unfinished);
    expect(store.sessions.list({ profile_id: profile.id })).toHaveLength(3);
    db.exec("UPDATE care_timers SET state='running'");
    const row = readTimer(db, profile.id)!;
    expect(progress(row, new Date(Date.parse(now) - 1))).toBe(0);
    expect(progress(row, new Date(Date.parse(now) + 3600000))).toBe(row.duration_ms);
    suspendCare(db, profile.id, new Date(Date.parse(now) + 12000));
    expect(readTimer(db, profile.id)).toMatchObject({
      state: 'paused',
      elapsed_ms: 12000,
      revision: 2,
    });
    store.sessions.delete('newer');
    expect(readTimer(db, profile.id)).toBeNull();
  } finally {
    db.close();
  }
});

it('keeps skipped ratings missing even when pain dropped. Only explicit feedback changes rank', () => {
  const blank = { ...session, helped: null, pain_before: 9, pain_after: 0 };
  const rank = (sessions: (typeof session)[]) =>
    recommendReliefActivities({
      mode: 'cycle',
      symptoms: ['lower_back_pain'],
      phase: 'luteal',
      sessions,
    });
  expect(rank([blank]).map((a) => a.id)).toEqual(rank([]).map((a) => a.id));
  expect(outcomeMemory(blank).metadata).not.toHaveProperty('helped');
  expect(outcomeMemory({ ...blank, helped: 0 }).metadata).toHaveProperty('helped', 0);
  const latest = {
    ...blank,
    id: 'last',
    helped: -1 as const,
    completed_at: new Date(Date.parse(now) + 1).toISOString(),
  };
  expect(
    rank([...Array.from({ length: 30 }, (_, n) => ({ ...session, id: String(n) })), latest]).at(-1),
  ).toMatchObject({ id: session.activity_id, feedback: -1, outcomeId: latest.id });
});

it('rejects mismatched source, time, device, version and answers before claiming a result', () => {
  const capture = {
    origin: 'ios' as const,
    clientEventId: 'captured',
    occurredAt: now,
    timeZone: 'UTC',
  };
  const receipt = {
    clientEventId: 'captured',
    entryId: session.id,
    receivedAt: now,
    revision: 1,
    replayed: false,
  };
  const timer = {
    id: session.id,
    revision: 3,
    measuredAt: now,
    state: 'completed',
    here: true,
    durationMs: 60000,
    elapsedMs: 59000,
  };
  const answer = {
    action: 'complete',
    id: session.id,
    revision: 2,
    notes: session.notes,
    pain_after: session.pain_after,
    helped: session.helped,
  };
  const result = {
    accepted: true,
    existing: false,
    timer,
    session,
    receipt,
    memoryStatus: 'off',
    safety: evaluateClinicalSafety({ mode: 'cycle' }),
  };
  expect(confirmedCare(result, capture, answer)).toBe(true);
  for (const minimumLevel of ['urgent', 'caution'])
    expect(confirmedCare(result, capture, { ...answer, minimumLevel })).toBe(false);
  const urgent = {
    ...result,
    safety: evaluateClinicalSafety({ mode: 'cycle', minimumLevel: 'urgent' }),
  };
  expect(confirmedCare(urgent, capture, { ...answer, minimumLevel: 'urgent' })).toBe(true);
  expect(
    confirmedCare({ ...urgent, memoryStatus: 'pending' }, capture, {
      ...answer,
      minimumLevel: 'urgent',
    }),
  ).toBe(false);
  const opening = {
    ...result,
    timer: { ...timer, revision: 1, state: 'running' },
    session: { ...session, completed_at: null },
  };
  const request = {
    action: 'start',
    activity_id: session.activity_id,
    pain_before: session.pain_before,
    excludeCyclePhase: true,
  };
  expect(confirmedCare(opening, capture, request)).toBe(false);
  expect(
    confirmedCare(
      { ...opening, session: { ...opening.session, phase_or_trimester: 'cycle' } },
      capture,
      request,
    ),
  ).toBe(true);
  for (const patch of [
    { id: 'other' },
    { elapsedMs: 60001 },
    { measuredAt: 'yesterday' },
    { here: false },
    { revision: 4 },
    { state: 'stopped' },
  ])
    expect(confirmedCare({ ...result, timer: { ...timer, ...patch } }, capture, answer)).toBe(
      false,
    );
  expect(confirmedCare(result, capture, { ...answer, helped: null })).toBe(false);
  expect(confirmedCare(result, { ...capture, clientEventId: 'different' }, answer)).toBe(false);
});

it('counts time outside the sheet without rewinding on a stale observation and resets only with a confirmed transition', () => {
  let ms = 0;
  const clock = new CareClock(() => ms);
  const timer: CareTimer = {
    id: 'care',
    state: 'running',
    here: true,
    revision: 1,
    elapsedMs: 0,
    durationMs: 120000,
    changedAt: now,
    measuredAt: now,
  };
  clock.observe(timer);
  ms = 78000;
  clock.observe({ ...timer, elapsedMs: 12000 });
  expect(clock.elapsed(timer)).toBe(78000);
  const paused = { ...timer, state: 'paused' as const, revision: 2, elapsedMs: 79500 };
  clock.observe(paused);
  ms += 60000;
  expect(clock.elapsed(paused)).toBe(79500);
  const resumed = { ...paused, state: 'running' as const, revision: 3 };
  clock.observe(resumed);
  ms += 5000;
  expect(clock.elapsed(resumed)).toBe(84500);
  clock.observe({ ...resumed, elapsedMs: 89000 });
  ms += 50000;
  expect(clock.elapsed(resumed)).toBe(timer.durationMs);
  clock.observe(undefined);
  expect(clock.elapsed({ ...timer, id: 'next' })).toBe(0);
});

it('prefers the more recent deliberate yes on equally relevant activities, independent of missing pain scores', () => {
  const next = {
    ...session,
    id: 'recent',
    activity_id: 'breathing-478',
    pain_before: null,
    pain_after: null,
    completed_at: new Date(Date.parse(now) + 1).toISOString(),
  };
  const ranked = recommendReliefActivities({
    mode: 'cycle',
    phase: 'menstrual',
    symptoms: [],
    sessions: [session, next],
  });
  expect(ranked[0]?.id).toBe(next.activity_id);
  expect(ranked[1]?.id).toBe(session.activity_id);
});
