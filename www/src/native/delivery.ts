import type { TrackingChange } from '../../../src/domain/events.js';
import {
  coverageFor,
  deviceCapacity,
  pendingReminders,
  type ReminderSchedule,
} from '../../../src/domain/reminder-plan.js';

type Permission = 'granted' | 'denied' | 'unavailable';
type Cue = 'save' | 'start' | 'stop' | 'breath' | 'urgent';
interface OSRequest {
  id: number;
  title: string;
  body: string;
  schedule: { at: Date; allowWhileIdle: boolean };
  extra: { stamp: string };
}
export interface DeliveryBridge {
  access: (ask: boolean) => Promise<Permission>;
  pending: () => Promise<{ id: number; stamp?: string; registered?: boolean }[]>;
  remove: (ids: number[]) => Promise<void>;
  delivered: () => Promise<number[]>;
  clearDelivered: (ids?: number[]) => Promise<void>;
  add: (items: OSRequest[]) => Promise<void>;
  pulse: (cue: Cue) => Promise<void>;
}
interface Registration {
  id: number;
  marker: string;
}
interface AlertIndex {
  read: () => readonly number[];
  registrations?: () => readonly Registration[];
  save: (ids: number[], registrations?: Registration[]) => Promise<void>;
}
export type Report = { revision: number; permission: Permission; registered: string[] };

// Android accepts signed 32-bit IDs. Resolve a collision within this installation deterministically.
function numberFor(text: string) {
  let value = 2166136261;
  for (const character of text) value = Math.imul(value ^ character.charCodeAt(0), 16777619);
  return value & 0x7fffffff || 1;
}

export function requests(
  owner: string,
  plan: ReminderSchedule,
  now: number,
  occupied: readonly number[] = [],
  visible: ReadonlySet<number> = new Set(),
) {
  const ids = new Set(occupied);
  const capacity = Math.max(0, deviceCapacity - occupied.filter((id) => !visible.has(id)).length);
  const periodIds: number[] = [];
  const registrations: Registration[] = [];
  const future = pendingReminders(plan, now);
  const items = future.slice(0, capacity).map((item) => {
    let id = numberFor(owner + '|' + item.id);
    while (ids.has(id)) id = (id % 0x7fffffff) + 1;
    ids.add(id);
    if (item.kind === 'period_upcoming') periodIds.push(id);
    if (item.marker) registrations.push({ id, marker: item.marker });
    return {
      id,
      title: 'HerSpace',
      body: 'You have a reminder.',
      schedule: { at: new Date(item.dueAt), allowWhileIdle: true },
      extra: {
        stamp:
          item.marker ??
          numberFor([owner, item.id, item.revision, item.dueAt].join('|')).toString(36),
      },
    };
  });
  return { items, periodIds, registrations, limited: items.length < future.length };
}

export function nextScheduleCheck(plan: ReminderSchedule, now: number) {
  const observed = Math.min(Date.parse(plan.generatedAt), now);
  const scheduled = Date.parse(pendingReminders(plan, observed)[0]?.dueAt ?? plan.through);
  const next = scheduled <= now ? now + Math.min(30000, scheduled - observed) : scheduled;
  return (plan.inFlight ?? []).reduce((earliest, item) => {
    const end = Date.parse(item.expiresAt);
    return end > now ? Math.min(earliest, end) : earliest;
  }, next);
}

function finishing(plan: ReminderSchedule, now: number, pausePeriods: boolean) {
  const markers = new Map<string, string>();
  for (const item of plan.inFlight ?? []) {
    if (Date.parse(item.expiresAt) > now && (!pausePeriods || item.kind !== 'period_upcoming'))
      markers.set(item.marker, item.kind);
  }
  // A device clock tick can precede the next service snapshot and the OS delivery callback.
  for (const item of plan.items)
    if (
      item.marker &&
      !plan.cancelledIds.includes(item.id) &&
      Date.parse(item.dueAt) <= now &&
      Date.parse(item.dueAt) + 86400000 > now
    )
      markers.set(item.marker, item.kind);
  return markers;
}

async function withdrawDelivered(api: DeliveryBridge, ids: Set<number>) {
  if (!ids.size) return;
  await api.clearDelivered([...ids]);
  if ((await api.delivered()).some((id) => ids.has(id)))
    throw new Error('Earlier reminders may still appear.');
}

export class Delivery {
  private work: Promise<void> = Promise.resolve();
  private current?: { owner: string; revision: number; signature: string };
  private generation = 0;
  private warned = false;
  private held?: { owner: string; revision: number };
  private tactile = false;
  constructor(
    private bridge: DeliveryBridge | null,
    private clock: () => number = Date.now,
  ) {}
  setTactile(enabled: boolean) {
    this.tactile = enabled;
  }
  urgent(active: boolean) {
    const first = active && !this.warned;
    this.warned = active;
    if (first) this.cue('urgent');
  }
  cue(kind: Cue) {
    if (!this.bridge || !this.tactile || (kind !== 'urgent' && this.warned)) return;
    void this.bridge.pulse(kind).catch(() => undefined);
  }
  private serial<T>(task: () => Promise<T>) {
    const next = this.work.then(task);
    this.work = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  hold(owner: string, revision: number) {
    const api = this.bridge;
    if (!api || (this.current?.owner === owner && this.current.revision > revision))
      return Promise.resolve();
    this.held = { owner, revision };
    return this.serial(async () => {
      if (this.held?.owner !== owner || this.held.revision !== revision) return;
      const prior = await api.pending();
      if (prior.length) await api.remove(prior.map((i) => i.id));
      await api.clearDelivered();
    });
  }
  async silenceChanged(change: TrackingChange, plan: ReminderSchedule, index?: AlertIndex) {
    if (change !== 'dates' && change !== 'estimates' && change !== 'care')
      return this.silenceOffline();
    const items = [...plan.items, ...(plan.inFlight ?? [])].filter(
      ({ kind }) =>
        (change !== 'dates' && (kind === 'relief_checkin' || kind === 'care_timer')) ||
        (change !== 'care' && kind === 'period_upcoming'),
    );
    const markers = items.flatMap(({ marker }) => (marker ? [marker] : []));
    if (markers.length !== items.length) return this.silenceOffline();
    const ids = (index?.registrations?.() ?? [])
      .filter(({ marker }) => markers.includes(marker))
      .map(({ id }) => id);
    if (change !== 'care') ids.push(...(index?.read() ?? []));
    await this.silenceOffline(markers, ids);
  }
  async silenceOffline(periodMarkers?: readonly string[], periodIds: readonly number[] = []) {
    const api = this.bridge;
    if (!api) return;
    const generation = this.generation;
    await this.serial(async () => {
      if (generation !== this.generation) return;
      const matches = (item: { stamp?: string }) =>
        !periodMarkers || (!!item.stamp && periodMarkers.includes(item.stamp));
      const before = await api.pending();
      const pending = before.filter(matches);
      if (generation !== this.generation) return;
      if (pending.length) await api.remove(pending.map((item) => item.id));
      if (!periodMarkers) await api.clearDelivered();
      else {
        const ids = new Set([...periodIds, ...pending.map((item) => item.id)]);
        for (const item of before) if (!matches(item)) ids.delete(item.id);
        await withdrawDelivered(api, ids);
      }
      if ((await api.pending()).some(matches))
        throw new Error('Earlier reminders may still appear.');
    });
  }
  reset() {
    this.held = undefined;
    this.generation++;
    this.tactile = false;
    this.warned = false;
    this.current = undefined;
    const api = this.bridge;
    return this.serial(async () => {
      if (!api) return;
      const prior = await api.pending();
      if (prior.length) await api.remove(prior.map((i) => i.id));
      await api.clearDelivered();
    });
  }
  sync(
    owner: string,
    plan: ReminderSchedule,
    enabled: boolean,
    ask = false,
    quiet = false,
    pausePeriods = false,
    index?: AlertIndex,
  ) {
    const generation = this.generation;
    return this.serial(async () => {
      const api = this.bridge;
      if (!api || generation !== this.generation) return;
      if (this.current?.owner === owner && this.current.revision > plan.revision) return;
      if (this.held?.owner === owner && this.held.revision >= plan.revision && !ask) return;
      this.held = undefined;
      const signature = JSON.stringify([plan.timeZone, plan.items, plan.cancelledIds]);
      if (
        this.current?.owner === owner &&
        this.current.revision === plan.revision &&
        this.current.signature !== signature
      )
        throw new Error(
          'The same schedule revision contains different requests. Refresh the schedule.',
        );
      this.current = { owner, revision: plan.revision, signature };
      const permission = enabled ? await api.access(ask) : ('unavailable' as const);
      const before = await api.pending();
      if (generation !== this.generation) return;
      // Keep the server revision intact while an offline check-in awaits acknowledgement.
      const eligiblePlan = pausePeriods
        ? { ...plan, items: plan.items.filter((item) => item.kind !== 'period_upcoming') }
        : plan;
      const instant = this.clock();
      const active = permission === 'granted' && !this.warned && !quiet;
      const due = active
        ? finishing(eligiblePlan, instant, pausePeriods)
        : new Map<string, string>();
      const finishingNow = before.filter((i) => i.stamp && due.has(i.stamp));
      const reserved = finishingNow.filter((i) => i.registered !== false).map((i) => i.id);
      const previous = index?.read() ?? [];
      const tracked = index?.registrations?.() ?? [];
      // Android keeps a triggered notification in getPending until it is dismissed.
      const visible = new Set(
        active && (reserved.length || previous.length || tracked.length)
          ? await api.delivered()
          : [],
      );
      if (generation !== this.generation) return;
      const { items, limited, periodIds, registrations } = active
        ? requests(owner, eligiblePlan, instant, reserved, visible)
        : { items: [], limited: false, periodIds: [], registrations: [] };
      const wanted = new Map(items.map((i) => [i.id, i.extra.stamp]));
      for (const i of finishingNow) {
        wanted.set(i.id, i.stamp!);
        if (due.get(i.stamp!) === 'period_upcoming') periodIds.push(i.id);
      }
      const known = new Map(
        before.filter((i) => i.registered !== false).map((i) => [i.id, i.stamp]),
      );
      const remove = before
        .filter((i) => !wanted.has(i.id) || wanted.get(i.id) !== i.stamp)
        .map((i) => i.id);
      const add = items.filter((i) => known.get(i.id) !== i.extra.stamp);
      if (remove.length) await api.remove(remove);
      if (permission !== 'granted' || this.warned || quiet) {
        await api.clearDelivered();
        if (previous.length || tracked.length) await index?.save([]);
      } else {
        const retired = new Set<number>();
        // The OS can remove a pending request before its banner is visible.
        for (const entry of tracked) {
          const { id, marker } = entry;
          if (wanted.get(id) === marker && !due.has(marker)) continue;
          if (due.has(marker) && (!wanted.has(id) || wanted.get(id) === marker)) {
            registrations.push(entry);
            if (due.get(marker) === 'period_upcoming') periodIds.push(id);
          } else if (
            plan.inFlight !== undefined &&
            visible.has(id) &&
            (!wanted.has(id) || known.get(id) !== wanted.get(id))
          ) {
            retired.add(id);
          }
        }
        if (pausePeriods) {
          const ids = new Set(previous);
          // Earlier builds have no protected index. Recover their stable IDs from the last plan.
          for (const id of plan.cancelledIds)
            if (id.includes(':period_upcoming:')) ids.add(numberFor(owner + '|' + id));
          for (const id of requests(owner, plan, Date.parse(plan.generatedAt)).periodIds)
            ids.add(id);
          for (const id of wanted.keys()) ids.delete(id);
          for (const id of ids) retired.add(id);
        } else {
          for (const id of previous)
            if (visible.has(id) && !wanted.has(id) && !retired.has(id)) periodIds.push(id);
        }
        await withdrawDelivered(api, retired);
        // Publish cancellation keys before scheduling, including across process termination.
        if (previous.length || tracked.length || periodIds.length || registrations.length)
          await index?.save([...new Set(periodIds)], registrations);
      }
      if (generation !== this.generation) return;
      if (this.held) return;
      const eligible = add.filter((item) => item.schedule.at.getTime() > this.clock());
      if (eligible.length && !this.warned) await api.add(eligible);
      const after = await api.pending();
      if (generation !== this.generation || this.held) return;
      if (this.warned && items.length) {
        if (after.length) await api.remove(after.map((item) => item.id));
        await api.clearDelivered();
        return;
      }
      const found = new Map(
        after.filter((i) => i.registered !== false).map((i) => [i.id, i.stamp]),
      );
      const checked = this.clock();
      const valid = items.filter(
        (i) => i.schedule.at.getTime() > checked && found.get(i.id) === i.extra.stamp,
      );
      const registered = valid.map((i) => i.extra.stamp);
      const finishingAfter = after.filter(
        (i) => i.stamp && due.has(i.stamp) && wanted.get(i.id) === i.stamp,
      );
      const remaining = finishingAfter.filter((i) => i.registered !== false);
      const expected =
        permission === 'granted' && !this.warned && !quiet
          ? requests(
              owner,
              eligiblePlan,
              checked,
              remaining.map((i) => i.id),
              visible,
            ).items.length
          : 0;
      const confirmed =
        valid.length === expected && after.length === valid.length + finishingAfter.length;
      // A fast device can cross the due instant before the service does. Reporting the
      // shortened list now would revoke the original registration just before delivery.
      const awaitingDueSnapshot =
        active &&
        eligiblePlan.items.some(
          (i) => i.dueAt > plan.generatedAt && Date.parse(i.dueAt) <= checked,
        );
      return {
        revision: plan.revision,
        permission,
        count: valid.length,
        limited,
        confirmed,
        awaitingDueSnapshot,
        registered,
        coverage: coverageFor(eligiblePlan, checked, registered),
      };
    });
  }
}
