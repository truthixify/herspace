import type { Reminder } from '../storage/repositories.js';

export type FutureReminder = {
  id: string;
  revision: number;
  kind: Reminder['kind'];
  dueAt: string;
  status: 'scheduled' | 'snoozed';
  display: string;
};
export interface ReminderSchedule {
  revision: number;
  generatedAt: string;
  through: string;
  timeZone: string;
  items: FutureReminder[];
  cancelledIds: string[];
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
