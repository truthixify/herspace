import type { Reminder } from '../storage/repositories.js';

export type FutureReminder = {
  id: string;
  revision: number;
  kind: Reminder['kind'] | 'care_timer';
  device?: string;
  dueAt: string;
  status: 'scheduled' | 'snoozed';
  display: string;
  marker?: string;
  sourceRevision?: number;
};
export interface ReminderSchedule {
  revision: number;
  generatedAt: string;
  through: string;
  timeZone: string;
  items: FutureReminder[];
  cancelledIds: string[];
  inFlight?: { marker: string; kind: FutureReminder['kind']; expiresAt: string }[];
}
export type InstalledPlan = {
  owner: string;
  revision: number;
  items: Pick<FutureReminder, 'id' | 'revision'>[];
};

export function reconcilePlan(
  previous: InstalledPlan | null,
  owner: string,
  schedule: ReminderSchedule,
) {
  if (previous?.owner === owner && previous.revision >= schedule.revision) return null;
  const known = new Map(
    (previous?.owner === owner ? previous.items : []).map((i) => [i.id, i.revision]),
  );
  const latest = new Map(schedule.items.map((i) => [i.id, i.revision]));
  const cancelIds = new Set(schedule.cancelledIds);
  for (const item of previous?.items ?? []) {
    if (previous?.owner !== owner || latest.get(item.id) !== item.revision) cancelIds.add(item.id);
  }
  const add = schedule.items.filter((i) => known.get(i.id) !== i.revision);
  const next = {
    owner,
    revision: schedule.revision,
    items: schedule.items.map(({ id, revision }) => ({ id, revision })),
  };
  return { cancelIds: [...cancelIds], add, next };
}

export const deviceCapacity = 60;
export function pendingReminders(plan: ReminderSchedule, now: number) {
  const cancelled = new Set(plan.cancelledIds);
  return plan.items
    .filter((i) => Date.parse(i.dueAt) > now && i.dueAt <= plan.through && !cancelled.has(i.id))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
}

export function coverageFor(plan: ReminderSchedule, now: number, registered: readonly string[]) {
  const future = pendingReminders(plan, now);
  const seen = new Set(registered);
  const next = future.find((i) => !i.marker || !seen.has(i.marker));
  const registeredCount = future.filter((i) => i.marker && seen.has(i.marker)).length;
  return {
    expected: future.length,
    registered: registeredCount,
    coveredThrough: next ? new Date(Date.parse(next.dueAt) - 1).toISOString() : plan.through,
    nextUncovered: next?.dueAt ?? null,
    renewAt: future[0]?.dueAt ?? plan.through,
  };
}
