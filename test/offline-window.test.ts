import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { managedSession, offlinePolicy } from '../src/managed/capabilities.js';
import { managedSettings } from '../src/managed/settings.js';
import {
  permitted,
  recordWindow,
  remaining,
  movementAllowed,
  permission,
  type Pair,
} from '../www/src/native/offline.js';
import { DraftFile } from '../www/src/native/queue.js';

const now = Date.UTC(2026, 11, 28, 15);
const at = (offset: number) => new Date(now + offset).toISOString();
const policy = { checkedAt: at(0), until: at(120000), minutes: 2 };
const pair: Pair = {
  platform: 'ios',
  scope: randomUUID(),
  deviceId: randomUUID(),
  endpoint: 'https://local.invalid',
  expiresAt: at(240000),
};
const context = {
  episodeId: randomUUID(),
  currentOrRecentPregnancy: true,
  trackingStatus: 'active' as const,
};
const guard = {
  active: true,
  verified: true,
  locked: false,
  available: true,
  elapsedMs: 30000,
  build: '2',
};
const offline = recordWindow(pair, policy, guard, context, now)!;
const book = { endpoint: pair.endpoint, scope: pair.scope, offline };
const after = (ms: number) => ({ ...guard, elapsedMs: guard.elapsedMs + ms });

it('requires an affirmative bounded operator policy and cuts off at session expiry', () => {
  expect(recordWindow(pair, undefined, guard, context, now)).toBeUndefined();
  for (const value of ['', '0', '-1', '1.5', '3h', '721', '60 '])
    expect(() => managedSettings({ HERSPACE_OFFLINE_MINUTES: value })).toThrow(
      /HERSPACE_OFFLINE_MINUTES/,
    );
  for (const value of [
    { ...policy, minutes: 0 },
    { ...policy, minutes: 1 },
    { ...policy, checkedAt: policy.until },
    { ...policy, minutes: 721 },
    { ...policy, scope: pair.scope },
  ])
    expect(offlinePolicy.safeParse(value).success).toBe(false);
  const stamp = Date.now();
  const verified = {
    surface: 'managed',
    synthetic: false,
    authenticated: true,
    deviceId: pair.deviceId,
    scope: pair.scope,
    next: 'open',
    capabilities: { verify: true, devices: true, personal: true, setup: true },
    expiresAt: new Date(stamp + 60000).toISOString(),
  };
  expect(managedSession.safeParse(verified).success).toBe(true);
  const current = {
    checkedAt: new Date(stamp).toISOString(),
    minutes: 2,
    until: verified.expiresAt,
  };
  expect(managedSession.safeParse({ ...verified, offline: current }).success).toBe(true);
  expect(
    managedSession.safeParse({
      ...verified,
      offline: { ...current, until: new Date(stamp + 90000).toISOString() },
    }).success,
  ).toBe(false);
  expect(
    recordWindow({ ...pair, expiresAt: at(60000) }, policy, guard, context, now),
  ).toBeUndefined();
  expect(remaining(book, { ...pair, expiresAt: at(60000) }, after(60000), now + 60000)).toBe(0);
});
it('neither unlock, restart nor clock edits restart the approved interval', () => {
  expect(remaining(book, pair, guard, now)).toBe(120000);
  expect(permitted(book, pair, after(119999), now + 119999, context)).toBe(true);
  expect(remaining(book, pair, after(120000), now + 119999)).toBe(0);
  expect(remaining(book, pair, after(119999), now + 120000)).toBe(0);
  expect(remaining(book, pair, after(110000), now + 100000)).toBe(0);
  expect(remaining(book, pair, after(1000), now - 1)).toBe(0);
  expect(remaining(book, pair, after(-1000), now + 100)).toBe(0);
  expect(remaining(book, pair, after(0), now + 50000)).toBe(0);
  for (const patch of [
    { available: false },
    { active: false },
    { locked: true },
    { verified: false },
    { elapsedMs: NaN },
    { build: '3' },
  ])
    expect(permitted(book, pair, { ...guard, ...patch }, now, context)).toBe(false);
  expect(recordWindow(pair, policy, { ...guard, available: false }, context, now)).toBeUndefined();
  expect(recordWindow(pair, policy, guard, context, now - 1000)).toBeUndefined();
});
it('requires the original endpoint, owner, device, build and episode even after another successful unlock', () => {
  for (const patch of [
    { scope: randomUUID() },
    { endpoint: 'https://next.invalid' },
    { deviceId: randomUUID() },
    { limit: 0 },
  ])
    expect(remaining(book, { ...pair, ...patch }, guard, now)).toBe(0);
  expect(remaining(book, { ...pair, platform: 'android' }, guard, now)).toBe(0);
  expect(permitted(book, pair, guard, now, { ...context, episodeId: randomUUID() })).toBe(false);
  expect(permitted(book, pair, guard, now, { ...context, trackingStatus: 'paused' })).toBe(false);
  expect(permitted(book, pair, guard, now, { ...context, currentOrRecentPregnancy: false })).toBe(
    false,
  );
  expect(permission.safeParse({ ...offline, episodeId: null }).success).toBe(false);
  expect(remaining(book, undefined, guard, now)).toBe(0);
  expect(remaining({ ...book, offline: undefined }, pair, guard, now)).toBe(0);
  expect(movementAllowed(context)).toBe(true);
  expect(movementAllowed({ ...context, trackingStatus: 'undated' })).toBe(true);
  expect(movementAllowed({ ...context, trackingStatus: 'paused' })).toBe(false);
  expect(movementAllowed({ ...context, trackingStatus: 'beyond-range' })).toBe(false);
});
it('migrates a disconnected queue, retries an interrupted policy change and rechecks access at the durable write boundary', async () => {
  const entry = {
    clientEventId: randomUUID(),
    episodeId: context.episodeId,
    origin: pair.platform,
    payload: { fetal_kicks: 1 as const },
    occurredAt: at(0),
    timeZone: 'Africa/Lagos',
  };
  const target = { scope: pair.scope, endpoint: pair.endpoint };
  let value: string | undefined = JSON.stringify({ version: 1, ...target, items: [entry] });
  let full = false;
  const bridge = {
    drafts: async () => ({ value }),
    saveDrafts: async (next: { value?: string }) => {
      if (full) throw new Error('Disk full');
      value = next.value;
    },
  };
  await expect(new DraftFile(bridge).open(target, 'android')).rejects.toThrow(/original/);
  const first = await new DraftFile(bridge).open(target, 'ios');
  await first.configure(offline);
  first.close();
  const prior = value;
  const next = await new DraftFile(bridge).open(target, 'ios');
  expect(next.read().book.items).toEqual([{ ...entry, review: false }]);
  expect(remaining(next.read().book, pair, after(60000), now + 60000)).toBe(60000);
  full = true;
  await expect(next.configure()).rejects.toThrow(/storage/);
  expect(value).toBe(prior);
  full = false;
  await expect(
    next.append({ ...entry, clientEventId: randomUUID() }, async (current) => {
      if (!permitted(current, pair, after(120000), now + 120000, context))
        throw new Error('Expired');
    }),
  ).rejects.toThrow('Expired');
  expect(value).toBe(prior);
  await next.configure();
  expect(next.read().book.offline).toBeUndefined();
  expect(JSON.parse(value!).items).toEqual([{ ...entry, review: false }]);
});

it('keeps the original monotonic clock when an accepted tracking change replaces the entry context', () => {
  const updated = {
    episodeId: null,
    trackingStatus: 'recovery' as const,
    currentOrRecentPregnancy: true,
  };
  const changed = recordWindow(pair, policy, after(90000), updated, now + 90000, book);
  expect(changed).toMatchObject({ ...updated, savedAt: now, elapsedMs: guard.elapsedMs });
  expect(remaining({ ...book, offline: changed }, pair, after(100000), now + 100000)).toBe(20000);
  expect(recordWindow(pair, policy, after(90000), updated, now + 50000, book)).toBeUndefined();
  expect(
    recordWindow({ ...pair, limit: 0 }, policy, after(90000), updated, now + 90000, book),
  ).toBeUndefined();
});
it('rejects unscoped movement and platform changes before touching storage or redirecting a queued item', async () => {
  let saved: string | undefined;
  let writes = 0;
  const queue = await new DraftFile({
    drafts: async () => ({ value: saved }),
    saveDrafts: async ({ value }) => {
      saved = value;
      writes++;
    },
  }).open(pair, pair.platform);
  const item = {
    clientEventId: randomUUID(),
    episodeId: context.episodeId,
    origin: pair.platform,
    payload: { fetal_kicks: 1 as const },
    occurredAt: at(0),
    timeZone: 'UTC',
  };
  expect(() => queue.append({ ...item, origin: 'android' })).toThrow(/original/);
  expect(() => queue.append({ ...item, episodeId: null })).toThrow(/original/);
  await expect(queue.configure({ ...offline, platform: 'android' })).rejects.toThrow(/original/);
  expect(writes).toBe(0);
  await queue.append(item);
  await queue.sync({
    verify: async () => {
      throw new Error('offline');
    },
    send: async () => {
      throw Error('unexpected');
    },
    accepted: () => {
      throw Error('unexpected');
    },
  });
  expect(queue.read().status).toBe('offline');
  await queue.configure(offline);
  await queue.configure({ ...offline });
  expect(writes).toBe(2);
  expect(queue.read().status).toBe('offline');
  expect(queue.read().book.items[0]).toMatchObject(item);
  await Promise.all([queue.configure({ ...offline, episodeId: randomUUID() }), queue.configure()]);
  expect(queue.read().book.offline).toBeUndefined();
  expect(JSON.parse(saved!).items[0]).toMatchObject(item);
});

it('stores only opaque period notification markers for disconnected cancellations, never titles, dates or unrelated requests', () => {
  const marker = randomUUID();
  const item = {
    id: randomUUID(),
    revision: 1,
    kind: 'period_upcoming' as const,
    dueAt: at(1000),
    status: 'scheduled' as const,
    display: 'Private title',
    marker,
  };
  const plan = {
    revision: 1,
    generatedAt: at(0),
    through: at(120000),
    timeZone: 'UTC',
    items: [item, { ...item, id: randomUUID(), kind: 'hydration' as const, marker: randomUUID() }],
    cancelledIds: [],
  };
  const cycle = {
    episodeId: null,
    trackingStatus: 'cycle' as const,
    currentOrRecentPregnancy: true,
  };
  const entry = recordWindow(pair, policy, guard, { ...cycle, reminderSchedule: plan }, now);
  expect(entry?.periodMarkers).toEqual([marker]);
  const inFlight = [item, plan.items[1]!].map(({ kind, marker }) => ({
    kind,
    marker,
    expiresAt: at(4400),
  }));
  const afterDue = recordWindow(
    pair,
    policy,
    guard,
    { ...cycle, reminderSchedule: { ...plan, items: [], inFlight } },
    now,
  );
  expect(afterDue?.periodMarkers).toEqual([marker]);
  for (const key of [item.id, item.dueAt, item.display, plan.items[1]!.marker])
    expect(JSON.stringify(entry)).not.toContain(key);
  expect(permission.safeParse({ ...entry, periodMarkers: ['sensitive text'] }).success).toBe(false);
  expect(movementAllowed(cycle)).toBe(false);
  expect(movementAllowed({ ...cycle, trackingStatus: 'wellbeing' })).toBe(false);
});

it('keeps past-year and uncertain screening separate in the protected window and rejects contradictory status', () => {
  const cycle = { ...context, episodeId: null, trackingStatus: 'cycle' as const };
  for (const pregnancyContext of ['recent', 'uncertain'] as const) {
    const next = { ...cycle, pregnancyContext };
    const offline = recordWindow(pair, policy, guard, next, now);
    expect(offline?.pregnancyContext).toBe(pregnancyContext);
    expect(movementAllowed(next)).toBe(false);
    expect(permitted({ ...pair, offline }, pair, guard, now, next)).toBe(true);
    expect(
      permitted({ ...pair, offline }, pair, guard, now, {
        ...next,
        pregnancyContext: pregnancyContext === 'recent' ? 'uncertain' : 'recent',
      }),
    ).toBe(false);
    expect(permission.safeParse({ ...offline, pregnancyContext: 'current' }).success).toBe(false);
    expect(permission.safeParse({ ...offline, currentOrRecentPregnancy: false }).success).toBe(
      false,
    );
    expect(permission.safeParse({ ...offline, ...context }).success).toBe(false);
  }
});

it('narrows a previous window in place without restarting its clock or changing a pending draft', async () => {
  let saved: string | undefined;
  const file = new DraftFile({
    drafts: async () => ({ value: saved }),
    saveDrafts: async ({ value }) => {
      saved = value;
    },
  });
  const queue = await file.open(pair, pair.platform);
  await queue.configure(offline);
  await queue.append({
    clientEventId: randomUUID(),
    episodeId: context.episodeId,
    origin: pair.platform,
    payload: { fetal_kicks: 1 },
    occurredAt: at(0),
    timeZone: 'UTC',
  });
  const items = queue.read().book.items;
  await file.restrict({ ...pair, scope: randomUUID(), limit: 0 });
  await file.restrict({ ...pair, deviceId: randomUUID(), limit: 0 });
  expect(queue.read().book.offline).toEqual(offline);
  await file.restrict({ ...pair, limit: 1 });
  const shorter = queue.read().book.offline!;
  expect(shorter.access).toEqual({ checkedAt: at(0), until: at(60000), minutes: 1 });
  expect(shorter.elapsedMs).toBe(offline.elapsedMs);
  expect(shorter.savedAt).toBe(offline.savedAt);
  queue.close();
  await file.restrict({ ...pair, limit: 30 });
  const resumed = await file.open(pair, pair.platform);
  expect(resumed.read().book.offline).toEqual(shorter);
  await file.restrict({ ...pair, limit: 0 });
  expect(resumed.read().book.offline).toBeUndefined();
  expect(resumed.read().book.items).toEqual(items);
  const cold = await file.open(pair, pair.platform);
  expect(cold.read().book.offline).toBeUndefined();
  expect(cold.read().book.items).toEqual(items);
});

it('keeps only scoped OS numbers through restart without enabling offline access or changing drafts', async () => {
  let saved: string | undefined;
  const file = new DraftFile({
    drafts: async () => ({ value: saved }),
    saveDrafts: async ({ value }) => {
      saved = value;
    },
  });
  const queue = await file.open(pair, pair.platform);
  const alerts = queue.periodAlerts(pair.deviceId);
  await alerts.save([42, 57]);
  expect(saved).toBeDefined();
  expect(queue.read().book.offline).toBeUndefined();
  expect(queue.read().book.items).toEqual([]);
  await expect(alerts.save([-1])).rejects.toThrow();
  await expect(alerts.save([2147483648])).rejects.toThrow();
  expect(alerts.read()).toEqual([42, 57]);
  const resumed = await file.open(pair, pair.platform);
  expect(resumed.periodAlerts(randomUUID()).read()).toEqual([]);
  expect(resumed.periodAlerts(pair.deviceId).read()).toEqual([42, 57]);
  await expect(alerts.save([])).rejects.toThrow();
  await expect(file.open({ ...pair, scope: randomUUID() }, pair.platform)).rejects.toThrow();
  const last = await file.open(pair, pair.platform);
  const marker = randomUUID();
  await last.periodAlerts(pair.deviceId).save([], [{ id: 11, marker }]);
  const reopened = await file.open(pair, pair.platform);
  const current = reopened.periodAlerts(pair.deviceId);
  expect(current.read()).toEqual([]);
  expect(current.registrations()).toEqual([{ id: 11, marker }]);
  expect(reopened.periodAlerts(randomUUID()).registrations()).toEqual([]);
  await expect(current.save([], [{ id: 11, marker: 'private text' }])).rejects.toThrow();
  expect(current.registrations()).toEqual([{ id: 11, marker }]);
  await current.save([]);
  expect(saved).toBeUndefined();
});
