import { openInbox, resolveAlert } from '../src/server/inbox.js';
import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { EventBus } from '../src/domain/events.js';
import { runSchedulerTick, schedulePainCheck } from '../src/domain/scheduler.js';
import { scheduleFor } from '../src/domain/schedule.js';
import { personalDelivery } from '../src/personal/delivery.js';
import { log, profile } from './fixtures.js';

function setup(count: number) {
  const db = openDatabase(':memory:');
  const store = repositories(db);
  const owner = store.profiles.create({
    ...profile,
    id: 'owner',
    timezone: 'UTC',
    quiet_hours_start: '00:00',
    quiet_hours_end: '00:00',
  });
  const bus = new EventBus(),
    due = new Date('2026-12-28T12:00:00.000Z'),
    before = new Date(due.getTime() - 10000);
  const stamp = '2026-12-28T10:00:00.000Z';
  runSchedulerTick(before, db, bus, owner.id);
  for (let i = 0; i < count; i++) {
    const id = randomUUID();
    store.logs.create({
      ...log,
      id,
      profile_id: owner.id,
      created_at: stamp,
      log_date: stamp.slice(0, 10),
      pain_level: 7,
    });
    schedulePainCheck(store, owner.id, id, stamp);
  }
  const plan = scheduleFor(store, owner, before, bus);
  const query = { device: randomUUID(), since: before.getTime() };
  const read = (at: Date, preparedCount: number, after?: string) =>
    personalDelivery(store, at, { ...query, after }, preparedCount);
  function advance(at: Date) {
    const items = runSchedulerTick(at, db, bus, owner.id);
    scheduleFor(store, owner, at, bus);
    return read(at, items.length);
  }
  return { db, due, bus, plan, read, advance, store, owner, query };
}

it('requests more work before the next routine and returns each same-instant opaque marker across pages', () => {
  const { db, due, plan, read, advance } = setup(67);
  try {
    const planned = plan.items.filter((item) => item.kind === 'relief_checkin');
    expect(planned).toHaveLength(67);
    const first = advance(due);
    expect(first.items).toHaveLength(32);
    expect(first.next).toBe(due.getTime() + 2000);
    const middle = advance(new Date(first.next!));
    expect(middle.next).toBe(due.getTime() + 4000);
    const now = new Date(middle.next!);
    const start = advance(now);
    expect(start.next).toBeGreaterThan(now.getTime() + 60000);
    const page = read(now, 0, start.after),
      last = read(now, 0, page.after);
    expect(last.after).toBeUndefined();
    expect(last.items).toHaveLength(3);
    const items = [...start.items, ...page.items, ...last.items];
    expect(items.map((item) => item.marker).sort()).toEqual(
      planned.map((item) => item.marker).sort(),
    );
    expect(items.every((item) => item.due === due.getTime() && !item.local)).toBe(true);
    expect(JSON.stringify(items)).not.toMatch(/relief_checkin|owner|pain/i);
  } finally {
    db.close();
  }
});
it('reads the preparation lease after interruption and waits until the claim can be retried', () => {
  const { db, due, bus, advance } = setup(1);
  let checks = 0;
  try {
    expect(() =>
      runSchedulerTick(due, db, bus, 'owner', {
        clock: () => due,
        check: () => {
          if (++checks === 2) throw new Error('Interrupted');
        },
      }),
    ).toThrow('Interrupted');
    const wait = advance(due);
    expect(wait.items).toHaveLength(0);
    expect(wait.next).toBe(due.getTime() + 30000);
    expect(advance(new Date(wait.next!)).items).toHaveLength(1);
  } finally {
    db.close();
  }
});

it('binds page cursors to device and live source revisions, and rejects stale taps without returning prior content', () => {
  const { db, due, advance, store, owner, query } = setup(67);
  try {
    advance(due);
    advance(new Date(due.getTime() + 2000));
    const now = new Date(due.getTime() + 4000);
    advance(now);
    const scope = { db, now, profile: owner, store };
    const audience = { device: query.device, environment: randomUUID() };
    const initial = openInbox(scope, audience, new URLSearchParams());
    expect(initial.items).toHaveLength(40);
    expect(initial.total).toBeGreaterThanOrEqual(67);
    expect(initial.after).toBe(initial.items[39]!.id);
    const nav = new URLSearchParams({ cursor: initial.cursor, after: initial.after! });
    const next = openInbox(scope, audience, nav);
    expect(next.cursor).toBe(initial.cursor);
    expect(next.after).toBeNull();
    const all = [...initial.items, ...next.items];
    expect(new Set(all.map((item) => item.id)).size).toBe(initial.total);
    expect(
      new Set(all.filter((i) => i.category === 'followup').map((item) => item.marker)).size,
    ).toBe(67);
    const item = initial.items.find((i) => i.category === 'followup')!;
    const input = { marker: item.marker, revision: item.revision };
    expect(resolveAlert(scope, audience, input)).toEqual(item);
    expect(() => openInbox(scope, { ...audience, device: randomUUID() }, nav)).toThrow(/changed/);
    expect(() =>
      resolveAlert({ ...scope, now: new Date(item.expiresAt) }, audience, input),
    ).toThrow(/changed/);
    expect(() => openInbox({ ...scope, now: new Date(item.expiresAt) }, audience, nav)).toThrow(
      /changed/,
    );
  } finally {
    db.close();
  }
});
