import { expect, it, vi } from 'vitest';
import {
  Delivery,
  requests,
  nextScheduleCheck,
  type DeliveryBridge,
} from '../www/src/native/delivery.js';
import type { FutureReminder, ReminderSchedule } from '../src/domain/reminder-plan.js';
import { recorderFormat, recordingType } from '../src/domain/audio-format.js';

const at = Date.parse('2026-12-28T12:00:00.000Z');
function item(id = 'private-pain-occurrence', minutes = 120, revision = 1): FutureReminder {
  return {
    id,
    status: 'scheduled',
    kind: 'relief_checkin',
    revision,
    dueAt: new Date(at + minutes * 60000).toISOString(),
    display: 'Private pregnancy note and lab filename',
  };
}
function snapshot(
  revision = 1,
  items = [item()],
  timeZone = 'UTC',
  cancelledIds: string[] = [],
): ReminderSchedule {
  return {
    revision,
    timeZone,
    items,
    cancelledIds,
    generatedAt: new Date(at).toISOString(),
    through: new Date(at + 168 * 3600000).toISOString(),
  };
}

function device() {
  let time = at;
  let permission: 'granted' | 'denied' = 'granted';
  const pending = new Map<number, { stamp: string; at: number }>();
  const delivered: number[] = [];
  const api = {
    access: vi.fn(async (_ask: boolean) => permission),
    pending: vi.fn(async () => [...pending].map(([id, i]) => ({ id, stamp: i.stamp }))),
    remove: vi.fn(async (ids: number[]) => {
      ids.forEach((id) => pending.delete(id));
    }),
    add: vi.fn(async (items: Parameters<DeliveryBridge['add']>[0]) => {
      for (const next of items) {
        expect(pending.has(next.id)).toBe(false);
        pending.set(next.id, { stamp: next.extra.stamp, at: next.schedule.at.getTime() });
      }
    }),
    pulse: vi.fn(async (_kind: string) => {}),
    delivered: vi.fn(async () => [...delivered]),
    clearDelivered: vi.fn(async (ids?: number[]) => {
      for (let i = delivered.length - 1; i >= 0; i--)
        if (!ids || ids.includes(delivered[i]!)) delivered.splice(i, 1);
    }),
  } satisfies DeliveryBridge;
  const clock = () => time;
  const restart = () => new Delivery(api, clock);
  return {
    api,
    delivered,
    pending,
    app: restart(),
    restart,
    deny: () => {
      permission = 'denied';
    },
    advance: (minutes: number) => {
      time += minutes * 60000;
      for (const [id, entry] of pending) {
        if (entry.at > time) continue;
        delivered.push(id);
        pending.delete(id);
      }
    },
  };
}

it('schedules just one two-hour follow-up across repeated stream events, cold start and resume', async () => {
  const { app, api, restart, pending, advance, delivered } = device();
  await app.sync('owner', snapshot(), false);
  expect(api.access).not.toHaveBeenCalled();
  await Promise.all([
    app.sync('owner', snapshot(), true, true),
    app.sync('owner', snapshot(), true),
  ]);
  expect(api.access.mock.calls).toEqual([[true], [false]]);
  expect(api.add).toHaveBeenCalledTimes(1);
  const added = api.add.mock.calls[0]![0][0]!;
  expect(added.title).toBe('HerSpace');
  expect(added.body).toBe('You have a reminder.');
  expect(added.schedule.at.getTime()).toBe(at + 7200000);
  expect(JSON.stringify(added)).not.toMatch(/private|pain|pregnancy|lab|owner|relief/i);
  const next = restart();
  await next.sync('owner', snapshot(), true);
  advance(119);
  expect(delivered).toHaveLength(0);
  expect(pending.size).toBe(1);
  advance(1);
  await next.sync('owner', snapshot(), true);
  advance(60);
  expect(delivered).toEqual([added.id]);
  expect(api.add).toHaveBeenCalledTimes(1);
  expect(pending.size).toBe(0);
});

it('cancels replaced items, respects a deferred quiet-hours plan, travel, snooze and acknowledgement', async () => {
  const { app, api, advance, pending, delivered } = device();
  await app.sync('a', snapshot(), true);
  const [id] = pending.keys();
  await app.sync('a', snapshot(2, [item(undefined, 360, 2)]), true);
  expect([...pending.keys()]).toEqual([id]);
  expect(api.remove).toHaveBeenCalledWith([id]);
  advance(121);
  expect(delivered).toHaveLength(0);
  const moved = snapshot(
    3,
    [{ ...item(undefined, 390, 3), status: 'snoozed' }, item('water', 180, 3)],
    'Asia/Tokyo',
  );
  await app.sync('a', moved, true);
  expect(
    Array.from(pending.values())
      .map((i) => i.at)
      .sort(),
  ).toEqual([at + 180 * 60000, at + 390 * 60000]);
  expect(await app.sync('a', snapshot(), true)).toBeUndefined();
  expect(pending.size).toBe(2);
  await app.sync('a', snapshot(4, [], 'Asia/Tokyo', [item().id]), true);
  expect(pending.size).toBe(0);
  advance(900);
  expect(delivered).toHaveLength(0);
});

it('clears alerts on a denied permission, pause, sign-out or revocation and reconciles a missing OS request', async () => {
  const { app, api, advance, pending, delivered, deny } = device();
  await app.sync('first', snapshot(), true);
  pending.clear();
  await app.sync('first', snapshot(), true);
  expect(api.add).toHaveBeenCalledTimes(2);
  app.urgent(true);
  await app.sync('first', snapshot(), true);
  expect(pending.size).toBe(0);
  app.urgent(false);
  await app.sync('first', snapshot(), true);
  await app.reset();
  expect(pending.size).toBe(0);
  await app.sync('second', snapshot(), true);
  expect(pending.size).toBe(1);
  deny();
  expect(await app.sync('second', snapshot(), true)).toMatchObject({
    permission: 'denied',
    count: 0,
  });
  expect(pending.size).toBe(0);
  advance(200);
  expect(delivered).toHaveLength(0);
  expect(api.clearDelivered).toHaveBeenCalled();
});

it('does not revive reminders when permission resolves after the account closes', async () => {
  const { app, api, pending } = device();
  const waiting = Promise.withResolvers<'granted'>();
  api.access.mockImplementationOnce(() => waiting.promise);
  const request = app.sync('owner', snapshot(), true, true);
  await Promise.resolve();
  expect(api.access).toHaveBeenCalledTimes(1);
  const closed = app.reset();
  waiting.resolve('granted');
  await Promise.all([request, closed]);
  expect(api.add).not.toHaveBeenCalled();
  expect(pending.size).toBe(0);
});

it('uses a bounded near-term schedule and sends no routine taps during an alert', async () => {
  const schedule = requests(
    'a',
    snapshot(
      1,
      Array.from({ length: 68 }, (_, i) => item('item' + i, 100 - i)),
    ),
    at,
  );
  expect(schedule.limited).toBe(true);
  expect(schedule.items).toHaveLength(60);
  expect(schedule.items[0]?.schedule.at.getTime()).toBe(at + 33 * 60000);
  expect(new Set(schedule.items.map((i) => i.id)).size).toBe(60);
  const { app, api } = device();
  app.cue('start');
  expect(api.pulse).not.toHaveBeenCalled();
  app.setTactile(true);
  app.cue('start');
  app.cue('stop');
  app.cue('breath');
  app.cue('save');
  app.urgent(true);
  app.urgent(true);
  app.cue('breath');
  app.cue('save');
  app.setTactile(false);
  app.urgent(false);
  app.cue('save');
  expect(api.pulse.mock.calls.flat()).toEqual(['start', 'stop', 'breath', 'save', 'urgent']);
  const browser = new Delivery(null);
  browser.cue('urgent');
  expect(await browser.sync('web', snapshot(), true, true)).toBeUndefined();
  await browser.reset();
});

it('negotiates MP4 on iPhone, WebM on Android, and only recognized recording MIME types', () => {
  expect(recorderFormat('ios', () => true)).toBe('audio/mp4;codecs=mp4a.40.2');
  expect(recorderFormat('android', () => true)).toBe('audio/webm;codecs=opus');
  expect(recorderFormat('web', (t) => t === 'audio/mp4')).toBe('audio/mp4');
  expect(recorderFormat('ios', () => false)).toBeUndefined();
  for (const mime of ['audio/M4A', 'audio/x-m4a', 'audio/mp4;codecs=mp4a.40.2'])
    expect(recordingType(mime)).toBe('audio/mp4');
  expect(recordingType('audio/webm;codecs=opus')).toBe('audio/webm');
  expect(recordingType('video/mp4')).toBeUndefined();
});

it('holds an obsolete plan immediately while a tracking change is still in flight and rejects a late response', async () => {
  const { app, api, pending, delivered, advance } = device();
  const initial = snapshot(1, [item('one', 1), item('two', 2)]);
  await app.sync('scope', initial, true);
  advance(1);
  expect(delivered).toHaveLength(1);
  expect(pending.size).toBe(1);
  const began = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  api.access.mockImplementationOnce(async () => {
    began.resolve();
    await late.promise;
    return 'granted';
  });
  const old = app.sync('scope', initial, true);
  await began.promise;
  const hold = app.hold('scope', 1);
  late.resolve();
  await Promise.all([old, hold]);
  expect(delivered).toHaveLength(0);
  expect(pending.size).toBe(0);
  expect(await app.sync('scope', initial, true)).toBeUndefined();
  const revised = snapshot(2, [item('changed', 2, 2)]);
  expect((await app.sync('scope', revised, true))?.count).toBe(1);
  await app.hold('scope', 1);
  expect(pending.size).toBe(1);
  delivered.push(1);
  await app.sync('scope', snapshot(3, []), true, false, true);
  expect(delivered).toHaveLength(0);
  expect(pending.size).toBe(0);
  await app.sync('scope', revised, true);
  expect(pending.size).toBe(0);
});

it('advances through all 85 occurrences in order, renews after process loss, and does not duplicate a fired ID', async () => {
  const d = device();
  const plan = snapshot(
    1,
    Array.from({ length: 85 }, (_, n) => ({
      ...item('occurrence-' + n, n + 1),
      marker: crypto.randomUUID(),
    })),
  );
  const stamps = plan.items.map((i) => i.marker);
  let client = d.app;
  for (const elapsed of [0, 10, 25, 65, 85]) {
    const result = await client.sync('owner', plan, true);
    const expected = stamps.slice(elapsed, elapsed + 60);
    expect(result?.registered).toEqual(expected);
    expect(result?.coverage.registered).toBe(expected.length);
    expect(result?.coverage.nextUncovered).toBe(plan.items[elapsed + 60]?.dueAt ?? null);
    expect(result?.confirmed).toBe(true);
    expect(d.delivered).toHaveLength(elapsed);
    expect(new Set(d.delivered).size).toBe(elapsed);
    const next = new Map([
      [0, 10],
      [10, 25],
      [25, 65],
      [65, 85],
    ]).get(elapsed);
    if (next) d.advance(next - elapsed);
    client = d.restart();
  }
  expect(d.api.add.mock.calls.flatMap(([batch]) => batch.map((row) => row.extra.stamp))).toEqual(
    stamps,
  );
});
it('never reports unobserved requests as registered, repairs a partial add and refuses same-revision substitution', async () => {
  const d = device();
  const plan = snapshot(
    1,
    [1, 2, 3].map((n) => ({ ...item('id' + n, n), marker: crypto.randomUUID() })),
  );
  const store = d.api.add.getMockImplementation()!;
  d.api.add.mockImplementationOnce(async (rows) => store(rows.slice(0, 1)));
  const first = await d.app.sync('owner', plan, true);
  expect(first).toMatchObject({
    confirmed: false,
    count: 1,
    registered: [plan.items[0]!.marker],
    coverage: { expected: 3, nextUncovered: plan.items[1]!.dueAt },
  });
  expect((await d.app.sync('owner', plan, true))?.confirmed).toBe(true);
  expect(d.api.add.mock.calls.at(-1)?.[0]).toHaveLength(2);
  await expect(d.app.sync('owner', snapshot(1, [item('replace')]), true)).rejects.toThrow(
    'same schedule revision',
  );
  expect(d.pending.size).toBe(3);
});
it('replaces the full plan when more than 256 cancellations separate two snapshots', async () => {
  const d = device();
  const plan = snapshot(
    4,
    Array.from({ length: 350 }, (_, n) => ({
      ...item('many' + n, n + 1),
      marker: crypto.randomUUID(),
    })),
  );
  await d.app.sync('owner', plan, true);
  const prior = [...d.pending.keys()];
  const next = snapshot(
    10,
    [item('new', 12, 10)],
    'UTC',
    plan.items.slice(-256).map((i) => i.id),
  );
  await d.restart().sync('owner', next, true);
  expect(d.pending.size).toBe(1);
  expect(d.api.remove).toHaveBeenCalledWith(prior);
});

it('withdraws only period requests offline, preserves other reminders and checks a stale OS cancellation', async () => {
  const { app, pending, api, restart, delivered } = device();
  const period = {
    ...item('expected', 120),
    kind: 'period_upcoming' as const,
    marker: '83420bbf-75ea-46e4-acac-45401435afbf',
  };
  const water = {
    ...item('water', 150),
    kind: 'hydration' as const,
    marker: 'db22a0fb-50e2-45d3-a2bd-def46d0475f3',
  };
  const plan = snapshot(40, [period, water]);
  await app.sync('owner', plan, true);
  expect(pending.size).toBe(2);
  const reopened = restart();
  api.remove.mockImplementationOnce(async () => {});
  await expect(reopened.silenceOffline([period.marker])).rejects.toThrow(/Earlier reminders/);
  await reopened.silenceOffline([period.marker]);
  expect([...pending.values()].map((v) => v.stamp)).toEqual([water.marker]);
  const paused = await reopened.sync('owner', plan, true, false, false, true);
  expect(paused?.confirmed).toBe(true);
  expect(paused?.registered).toEqual([water.marker]);
  expect([...pending.values()].map((v) => v.stamp)).toEqual([water.marker]);
  await reopened.sync('owner', snapshot(41, [water]), true);
  expect(await reopened.sync('owner', plan, true)).toBeUndefined();
  expect([...pending.values()].map((v) => v.stamp)).toEqual([water.marker]);
  delivered.push(1);
  await reopened.silenceOffline();
  expect(pending.size).toBe(0);
  expect(delivered).toEqual([]);
});

it('a changed date withdraws just the delivered and pending period alerts, preserving care and hydration', async () => {
  const { app, pending, advance, delivered, restart } = device();
  const plan = snapshot(3, [
    { ...item('period', 2), kind: 'period_upcoming', marker: crypto.randomUUID() },
    { ...item('care', 3), kind: 'relief_checkin', marker: crypto.randomUUID() },
    { ...item('timer', 8), kind: 'care_timer', marker: crypto.randomUUID() },
    { ...item('period2', 9), kind: 'period_upcoming', marker: crypto.randomUUID() },
    { ...item('water', 10), kind: 'hydration', marker: crypto.randomUUID() },
  ]);
  const ids: number[] = [];
  const index = {
    read: () => ids,
    save: async (next: number[]) => {
      ids.splice(0, ids.length, ...next);
    },
  };
  await app.sync('owner', plan, true, false, false, false, index);
  const [period, care, timer, later, water] = [...pending.keys()];
  expect(ids).toEqual([period, later]);
  advance(4);
  expect(delivered).toEqual([period, care]);
  await restart().silenceChanged('dates', plan, index);
  expect(delivered).toEqual([care]);
  expect([...pending.keys()]).toEqual([timer, water]);
});

it('withdraws delivered period notices after a restart without removing delivered or pending hydration', async () => {
  const { app, pending, api, advance, restart, delivered } = device();
  const prep = {
    ...item('cycle', 10),
    kind: 'period_upcoming' as const,
    marker: crypto.randomUUID(),
  };
  const water = { ...item('water', 15), kind: 'hydration' as const, marker: crypto.randomUUID() };
  const later = {
    ...water,
    ...item('later', 30),
    kind: 'hydration' as const,
    marker: crypto.randomUUID(),
  };
  const plan = snapshot(10, [prep, water, later]);
  const ids: number[] = [];
  const ledger = {
    read: () => ids,
    save: async (next: number[]) => {
      ids.splice(0, ids.length, ...next);
    },
  };
  await app.sync('owner', plan, true, false, false, false, ledger);
  const [periodId, waterId, pendingId] = [...pending.keys()];
  expect(ids).toEqual([periodId]);
  advance(16);
  expect(delivered).toEqual([periodId, waterId]);
  const reopened = restart();
  api.clearDelivered.mockImplementationOnce(async () => {});
  await expect(reopened.silenceOffline([prep.marker], ids)).rejects.toThrow(/Earlier reminders/);
  await reopened.silenceOffline([prep.marker], ids);
  expect(delivered).toEqual([waterId]);
  expect([...pending.keys()]).toEqual([pendingId]);
  expect(api.clearDelivered).toHaveBeenLastCalledWith([periodId]);
});

it('keeps a valid visible notice until a hold, even if its cancellation has fallen out of the snapshot', async () => {
  const { app, pending, api, advance, restart, delivered } = device();
  const period = {
    ...item('owner:period_upcoming:date', 1),
    kind: 'period_upcoming' as const,
    marker: crypto.randomUUID(),
  };
  let saved: number[] = [];
  const ledger = {
    read: () => saved,
    save: async (ids: number[]) => {
      saved = ids;
    },
  };
  await app.sync('owner', snapshot(20, [period]), true, false, false, false, ledger);
  const [id] = [...pending.keys()];
  advance(2);
  const after = snapshot(
    22,
    [],
    'UTC',
    Array.from({ length: 256 }, (_, n) => 'old-' + n),
  );
  await restart().sync('owner', after, true, false, false, false, ledger);
  expect(delivered).toEqual([id]);
  expect(saved).toEqual([id]);
  api.clearDelivered.mockImplementationOnce(async () => {});
  await expect(restart().sync('owner', after, true, false, false, true, ledger)).rejects.toThrow(
    /Earlier reminders/,
  );
  expect(saved).toEqual([id]);
  const checked = await restart().sync('owner', after, true, false, false, true, ledger);
  expect(checked?.confirmed).toBe(true);
  expect(delivered).toEqual([]);
  expect(saved).toEqual([]);
});

it('recovers period IDs from the service cancellation list after an upgrade with no local index', async () => {
  const { app, pending, advance, restart, delivered } = device();
  const period = {
    ...item('owner:period_upcoming:date', 1),
    kind: 'period_upcoming' as const,
    marker: crypto.randomUUID(),
  };
  const water = { ...item('owner:hydration:later', 1), kind: 'hydration' as const };
  await app.sync('owner', snapshot(10, [period, water]), true);
  const other = [...pending].find(([, n]) => n.stamp !== period.marker)![0];
  advance(2);
  await restart().sync(
    'owner',
    snapshot(11, [], 'UTC', [period.id, water.id]),
    true,
    false,
    false,
    true,
  );
  expect(delivered).toEqual([other]);
});

it('never cancels a still-eligible OS delivery at its due instant and never enqueues it again', async () => {
  const { app, pending, restart, api } = device();
  const due = { ...item('now', 1), marker: crypto.randomUUID(), kind: 'period_upcoming' as const };
  const later = { ...item('water', 7), marker: crypto.randomUUID(), kind: 'hydration' as const };
  await app.sync('owner', snapshot(1, [due, later]), true);
  const [id, second] = [...pending.keys()];
  const elapsed = new Delivery(api, () => at + 60010);
  const refreshed = {
    ...snapshot(2, [later], 'UTC', [due.id]),
    inFlight: [
      { marker: due.marker, kind: due.kind, expiresAt: new Date(at + 300000).toISOString() },
    ],
  };
  const first = await elapsed.sync('owner', snapshot(1, [due, later]), true);
  expect(first?.confirmed).toBe(true);
  expect(first?.awaitingDueSnapshot).toBe(true);
  const justEarly = {
    ...snapshot(1, [due, later]),
    generatedAt: new Date(at + 59600).toISOString(),
  };
  expect(nextScheduleCheck(justEarly, at + 60010)).toBe(at + 60410);
  expect([...pending.keys()]).toEqual([id, second]);
  const status = await elapsed.sync('owner', refreshed, true);
  expect(status?.confirmed).toBe(true);
  expect(status?.awaitingDueSnapshot).toBe(false);
  expect(status?.registered).toEqual([later.marker]);
  expect([...pending.keys()]).toEqual([id, second]);
  expect(api.remove).not.toHaveBeenCalled();
  await restart().sync('owner', refreshed, true, false, false, true);
  expect([...pending.keys()]).toEqual([second]);
  await elapsed.sync('owner', refreshed, true);
  expect([...pending.keys()]).toEqual([second]);
  expect(api.add).toHaveBeenCalledTimes(1);
});

it('still reports immediate withdrawal during a clock mismatch and retires a stored-only request', async () => {
  const { app, pending, api, deny } = device();
  const due = { ...item('scheduled', 1), marker: crypto.randomUUID() };
  await app.sync('owner', snapshot(1, [due]), true);
  const [id] = pending.keys();
  const elapsed = new Delivery(api, () => at + 60010);
  const stored = { id: id!, stamp: due.marker, registered: false };
  api.pending.mockResolvedValueOnce([stored]);
  deny();
  const state = await elapsed.sync('owner', snapshot(1, [due]), true);
  expect(state?.awaitingDueSnapshot).toBe(false);
  expect(state?.permission).toBe('denied');
  expect(pending.size).toBe(0);
});

it('an expired or unconfirmed in-flight marker cannot keep an obsolete request', async () => {
  const { app, pending, api } = device();
  const held = { ...item('held', 1), marker: crypto.randomUUID() };
  const revoked = { ...item('revoked', 1), marker: crypto.randomUUID() };
  await app.sync('owner', snapshot(1, [held, revoked]), true);
  const next = new Delivery(api, () => at + 120000);
  await next.sync(
    'owner',
    {
      ...snapshot(2, []),
      inFlight: [
        { marker: held.marker, kind: held.kind, expiresAt: new Date(at + 120000).toISOString() },
      ],
    },
    true,
  );
  expect(pending.size).toBe(0);
});

it('does not count a visible Android storage record as one of sixty pending slots', async () => {
  const { pending, api, app, delivered } = device();
  const sequence = Array.from({ length: 61 }, (_, n) => ({
    ...item('daily-' + n, n + 1),
    marker: crypto.randomUUID(),
  }));
  const plan = snapshot(1, sequence);
  await app.sync('owner', plan, true);
  const first = [...pending.keys()][0]!;
  const later = new Delivery(api, () => at + 61000);
  const beforeDisplay = await later.sync('owner', plan, true);
  expect(beforeDisplay?.count).toBe(59);
  expect(beforeDisplay?.limited).toBe(true);
  expect(pending.size).toBe(60);
  delivered.push(first);
  const after = await later.sync('owner', plan, true);
  expect(after).toMatchObject({ confirmed: true, limited: false, count: 60 });
  expect(after?.registered).toEqual(sequence.slice(1).map((r) => r.marker));
  expect(delivered).toEqual([first]);
  expect(api.remove).not.toHaveBeenCalled();
  expect(api.add).toHaveBeenCalledTimes(2);
  expect(api.add.mock.calls[1]![0]).toHaveLength(1);
});

function deviceLedger() {
  let periods: number[] = [];
  let local: { id: number; marker: string }[] = [];
  return {
    read: () => periods,
    registrations: () => local,
    save: async (ids: number[], next: typeof local = []) => {
      periods = ids;
      local = next;
    },
  };
}

it('keeps a period cancellation key between leaving pending and arriving on screen', async () => {
  const { app, pending, restart, advance, delivered } = device();
  const ledger = deviceLedger();
  const prep = {
    ...item('prep', 1),
    marker: crypto.randomUUID(),
    kind: 'period_upcoming' as const,
  };
  await app.sync('me', snapshot(1, [prep]), true, false, false, false, ledger);
  const [id] = pending.keys();
  advance(1);
  delivered.splice(0);
  const finishing = {
    ...snapshot(2, []),
    inFlight: [
      { marker: prep.marker, kind: prep.kind, expiresAt: new Date(at + 300000).toISOString() },
    ],
  };
  await restart().sync('me', finishing, true, false, false, false, ledger);
  expect(ledger.read()).toEqual([id]);
  delivered.push(id!, 4321);
  await restart().silenceOffline([], ledger.read());
  expect(delivered).toEqual([4321]);
});

it('withdraws only retired local notices after another device acts, a snooze or expiry', async () => {
  const { app, pending, restart, advance, delivered, api } = device();
  const ledger = deviceLedger();
  const first = { ...item('earlier', 1), marker: crypto.randomUUID() };
  const second = { ...item('second', 2), marker: crypto.randomUUID() };
  const third = { ...item('third', 3), marker: crypto.randomUUID() };
  const plan = { ...snapshot(1, [first, second, third]), inFlight: [] };
  await app.sync('me', plan, true, false, false, false, ledger);
  const [a, b, c] = [...pending.keys()];
  advance(3);
  delivered.push(7890);
  const next = {
    ...snapshot(2, []),
    inFlight: [second, third].map(({ marker, kind }) => ({
      marker,
      kind,
      expiresAt: new Date(at + 300000).toISOString(),
    })),
  };
  api.clearDelivered.mockImplementationOnce(async () => {});
  await expect(restart().sync('me', next, true, false, false, false, ledger)).rejects.toThrow(
    /Earlier reminders/,
  );
  expect(ledger.registrations().map((entry) => entry.id)).toContain(a);
  await restart().sync('me', next, true, false, false, false, ledger);
  expect(delivered).toEqual([b, c, 7890]);
  const later = {
    ...item('second', 17, 3),
    marker: crypto.randomUUID(),
    status: 'snoozed' as const,
  };
  const moved = { ...snapshot(3, [later]), inFlight: next.inFlight.slice(1) };
  expect(nextScheduleCheck(moved, at + 180000)).toBe(at + 300000);
  expect(nextScheduleCheck(moved, at + 300000)).toBe(Date.parse(later.dueAt));
  await restart().sync('me', moved, true, false, false, false, ledger);
  expect(delivered).toEqual([c, 7890]);
  expect(pending.get(b!)?.stamp).toBe(later.marker);
  advance(2);
  await restart().sync('me', moved, true, false, false, false, ledger);
  expect(delivered).toEqual([7890]);
  expect(ledger.registrations()).toEqual([{ id: b, marker: later.marker }]);
  expect(pending.size).toBe(1);
});
