import { z } from 'zod';
import { offlinePolicy, type OfflinePolicy } from '../../../src/managed/capabilities.js';

const context = z.strictObject({
  episodeId: z.uuid().nullable(),
  currentOrRecentPregnancy: z.boolean(),
  trackingStatus: z.enum([
    'cycle',
    'quiet',
    'recovery',
    'active',
    'undated',
    'paused',
    'beyond-range',
  ]),
});
export type EntryContext = z.infer<typeof context>;
export const permission = z
  .strictObject({
    ...context.shape,
    platform: z.enum(['ios', 'android']),
    deviceId: z.uuid(),
    access: offlinePolicy,
    build: z.string().min(1).max(100),
    elapsedMs: z.int().nonnegative(),
    savedAt: z.int().positive(),
  })
  .refine((row) => {
    const pregnancy = ['active', 'undated', 'paused', 'beyond-range'].includes(row.trackingStatus);
    return pregnancy === !!row.episodeId && (!pregnancy || row.currentOrRecentPregnancy);
  });
export type WindowRecord = z.infer<typeof permission>;
export type Pair = {
  deviceId: string;
  scope: string;
  endpoint: string;
  expiresAt: string;
  limit?: number;
  platform: 'ios' | 'android';
};
type Guard = {
  elapsedMs: number;
  build: string;
  active: boolean;
  locked: boolean;
  available: boolean;
  verified: boolean;
};
type Stored = {
  scope: string;
  endpoint: string;
  offline?: WindowRecord;
};
export function recordWindow(
  pair: Pair,
  policy: OfflinePolicy | undefined,
  guard: Guard,
  space: EntryContext,
  now: number,
  previous?: Stored,
) {
  if (
    !policy ||
    pair.limit === 0 ||
    !guard.active ||
    guard.locked ||
    !guard.available ||
    Date.parse(policy.until) > Date.parse(pair.expiresAt) ||
    now < Date.parse(policy.checkedAt) ||
    now >= Date.parse(policy.until)
  )
    return;
  const original = previous?.offline;
  const same = original?.access.checkedAt === policy.checkedAt;
  if (same && previous && remaining(previous, pair, guard, now) <= 0) return;
  const entry = permission.safeParse({
    platform: pair.platform,
    deviceId: pair.deviceId,
    access: policy,
    build: guard.build,
    elapsedMs: same ? original.elapsedMs : guard.elapsedMs,
    savedAt: same ? original.savedAt : now,
    episodeId: space.episodeId,
    currentOrRecentPregnancy: space.currentOrRecentPregnancy,
    trackingStatus: space.trackingStatus,
  });
  return entry.success ? entry.data : undefined;
}
export function remaining(book: Stored, pair: Pair | undefined, guard: Guard, now: number) {
  const entry = book.offline;
  if (
    !entry ||
    !pair ||
    entry.deviceId !== pair.deviceId ||
    entry.platform !== pair.platform ||
    book.scope !== pair.scope ||
    book.endpoint !== pair.endpoint ||
    guard.build !== entry.build ||
    !guard.active ||
    guard.locked ||
    !guard.available ||
    !Number.isSafeInteger(guard.elapsedMs) ||
    !Number.isSafeInteger(now)
  )
    return 0;
  const elapsed = guard.elapsedMs - entry.elapsedMs;
  const wall = now - entry.savedAt;
  if (elapsed < 0 || wall < 0 || Math.abs(elapsed - wall) > 2000) return 0;
  const until = Math.min(
    Date.parse(pair.expiresAt),
    Date.parse(entry.access.until),
    Date.parse(entry.access.checkedAt) + (pair.limit ?? entry.access.minutes) * 60000,
  );
  if (!Number.isFinite(until) || entry.savedAt < Date.parse(entry.access.checkedAt)) return 0;
  return Math.max(0, until - entry.savedAt - Math.max(elapsed, wall));
}
export function availableOffline(
  book: Stored,
  pair: Pair | undefined,
  guard: Guard,
  now: number,
  space: EntryContext,
) {
  const offline = book.offline;
  return (
    !!offline &&
    remaining(book, pair, guard, now) > 0 &&
    offline.episodeId === space.episodeId &&
    offline.trackingStatus === space.trackingStatus &&
    offline.currentOrRecentPregnancy === space.currentOrRecentPregnancy
  );
}
export function permitted(
  book: Stored,
  pair: Pair | undefined,
  guard: Guard,
  now: number,
  space: EntryContext,
) {
  return guard.verified && availableOffline(book, pair, guard, now, space);
}
export function movementAllowed(space: EntryContext) {
  return !!space.episodeId && ['active', 'undated'].includes(space.trackingStatus);
}
