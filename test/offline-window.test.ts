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
