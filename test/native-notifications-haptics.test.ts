import { expect, it, vi } from 'vitest';
import { Delivery, requests, type DeliveryBridge } from '../www/src/native/delivery.js';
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
    clearDelivered: vi.fn(async () => {
      delivered.length = 0;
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
