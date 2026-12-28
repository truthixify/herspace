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
  pending: () => Promise<{ id: number; stamp?: string }[]>;
  remove: (ids: number[]) => Promise<void>;
  clearDelivered: () => Promise<void>;
  add: (items: OSRequest[]) => Promise<void>;
  pulse: (cue: Cue) => Promise<void>;
}
export type Report = { revision: number; permission: Permission; registered: string[] };

// Android accepts signed 32-bit IDs. Resolve a collision within this installation deterministically.
function numberFor(text: string) {
  let value = 2166136261;
  for (const character of text) value = Math.imul(value ^ character.charCodeAt(0), 16777619);
  return value & 0x7fffffff || 1;
}

export function requests(owner: string, plan: ReminderSchedule, now: number) {
  const ids = new Set<number>();
  const future = pendingReminders(plan, now);
  const items = future.slice(0, deviceCapacity).map((item) => {
    let id = numberFor(owner + '|' + item.id);
    while (ids.has(id)) id = (id % 0x7fffffff) + 1;
    ids.add(id);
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
  return { items, limited: items.length < future.length };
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
  sync(owner: string, plan: ReminderSchedule, enabled: boolean, ask = false, quiet = false) {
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
      const { items, limited } =
        permission === 'granted' && !this.warned && !quiet
          ? requests(owner, plan, this.clock())
          : { items: [], limited: false };
      const wanted = new Map(items.map((i) => [i.id, i.extra.stamp]));
      const known = new Map(before.map((i) => [i.id, i.stamp]));
      const remove = before
        .filter((i) => !wanted.has(i.id) || wanted.get(i.id) !== i.stamp)
        .map((i) => i.id);
      const add = items.filter((i) => known.get(i.id) !== i.extra.stamp);
      if (remove.length) await api.remove(remove);
      if (permission !== 'granted' || this.warned || quiet) await api.clearDelivered();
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
      const found = new Map(after.map((i) => [i.id, i.stamp]));
      const checked = this.clock();
      const valid = items.filter(
        (i) => i.schedule.at.getTime() > checked && found.get(i.id) === i.extra.stamp,
      );
      const registered = valid.map((i) => i.extra.stamp);
      const expected =
        permission === 'granted' && !this.warned && !quiet
          ? requests(owner, plan, checked).items.length
          : 0;
      const confirmed = valid.length === expected && after.length === valid.length;
      return {
        revision: plan.revision,
        permission,
        count: valid.length,
        limited,
        confirmed,
        registered,
        coverage: coverageFor(plan, checked, registered),
      };
    });
  }
}
