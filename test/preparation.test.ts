import { removeTrackingColumns } from './previous-tracking-schema.js';
import { it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { EventBus } from '../src/domain/events.js';
import { runSchedulerTick } from '../src/domain/scheduler.js';
import { profile, log, now } from './fixtures.js';

function fixture() {
  const db = openDatabase(':memory:');
  const store = repositories(db);
  store.profiles.create(profile);
  store.logs.create({ ...log, created_at: '2026-12-28T09:30:00.000Z', pain_level: 6 });
  const bus = new EventBus();
  const delivered: string[] = [];
  bus.subscribe(profile.id, (event) => {
    if (event.type === 'reminder_due') delivered.push(event.reminder.id);
  });
  const id = 'profile:relief_checkin:log';
  function tick(delta = 0, interrupted?: number) {
    const instant = new Date(Date.parse(now) + delta);
    let calls = 0;
    return runSchedulerTick(instant, db, bus, profile.id, {
      clock: () => instant,
      check: () => {
        if (++calls === interrupted) throw new Error('Interrupted');
      },
    });
  }
  return { tick, db, store, id, delivered };
}

it.each([2, 3])(
  'keeps a bounded claim over process loss at check %i without publishing uncommitted changes',
  (interrupted) => {
    const { tick, db, store, id, delivered } = fixture();
    try {
      expect(() => tick(0, interrupted)).toThrow('Interrupted');
      expect(delivered).toEqual([]);
      expect(store.reminders.get(id)?.status).toBe('scheduled');
      const claim = db
        .prepare('SELECT * FROM preparations WHERE due=?')
        .get(Date.parse('2026-12-28T11:30:00Z'))!;
      expect(claim).toMatchObject({
        status: 'leased',
        attempts: 1,
        attempt_budget: 3,
        lease_until: Date.parse(now) + 30000,
        reconciled: null,
      });
      expect(tick(29999)).toEqual([]);
      expect(tick(30000).map((r) => r.id)).toContain(id);
      expect(tick(60000)).toEqual([]);
      expect(delivered.filter((k) => k === id)).toHaveLength(1);
      expect(
        db.prepare('SELECT * FROM preparations WHERE operation=?').get(String(claim.operation)),
      ).toMatchObject({
        status: 'prepared',
        attempts: 2,
        lease: null,
        reconciled: Date.parse(now) + 30000,
      });
    } finally {
      db.close();
    }
  },
);
it('limits attempts and allows only a new revision after repeated interruptions', () => {
  const { tick, db, id, delivered } = fixture();
  try {
    for (const offset of [0, 30000, 60000]) expect(() => tick(offset, 2)).toThrow('Interrupted');
    expect(tick(90000)).toEqual([]);
    expect(delivered).toEqual([]);
    const rows = db.prepare('SELECT * FROM preparations').all();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows)
      expect(row).toMatchObject({ status: 'exhausted', attempts: 3, lease: null });
    db.exec("UPDATE entry_sources SET revision=2 WHERE source_id='log'");
    expect(tick(120000).map((r) => r.id)).toEqual([id]);
    expect(
      db.prepare("SELECT source_revision FROM preparations WHERE status='prepared'").get()
        ?.source_revision,
    ).toBe(2);
  } finally {
    db.close();
  }
});
it('rechecks both source correction and withdrawal before a reclaimed follow-up can become visible', () => {
  for (const change of [
    'UPDATE daily_logs SET pain_level=1',
    'UPDATE entry_sources SET removed_at=occurred_at',
    "UPDATE daily_logs SET free_text='severe sudden abdominal pain'",
  ]) {
    const { tick, db, id, store, delivered } = fixture();
    try {
      expect(() => tick(0, 2)).toThrow('Interrupted');
      db.exec(change);
      tick(30001);
      expect(delivered).not.toContain(id);
      expect(store.reminders.get(id)).toBeFalsy();
      expect(
        db.prepare("SELECT count(*) n FROM preparations WHERE status='superseded'").get()?.n,
      ).toBe(1);
    } finally {
      db.close();
    }
  }
});
it('migrates an occupied prior store and preserves the original version if a wake table conflicts', () => {
  const root = mkdtempSync(join(tmpdir(), 'hs-wake-'));
  const path = join(root, 'state.db');
  try {
    let db = openDatabase(path);
    const store = repositories(db);
    store.profiles.create(profile);
    store.logs.create(log);
    db.exec(
      removeTrackingColumns +
        'DROP TABLE safety_notices;ALTER TABLE daily_logs DROP COLUMN declined_json;ALTER TABLE daily_logs DROP COLUMN cravings; ALTER TABLE pregnancies DROP COLUMN content_locale; DROP TABLE care_timers;DROP TABLE pattern_sources;DROP TABLE pattern_choices;DROP TABLE box_sources;DROP TABLE box_sections;DROP TABLE box_locations;DROP TABLE report_documents;DROP TABLE brief_previews;DROP TABLE brief_selections;DROP TABLE appointments;DROP TABLE box_brief_parts;DROP TABLE memory_copies;DROP TABLE conversation_evidence;DROP TABLE cleanup_bindings;DROP TRIGGER retract_choice;DROP TABLE conversation_choices;DROP TRIGGER retire_reply;DROP TABLE turn_reviews;DROP TABLE device_occurrences;DROP TABLE schedule_occurrences;DROP TABLE inbox_actions;DROP TABLE inbox_items;DROP TABLE inbox_preferences;DROP INDEX requests_by_permission;ALTER TABLE consent_events DROP COLUMN terms_json;DROP TABLE audit_events;DROP TABLE wake_policy;DROP TABLE preparations;DROP TABLE wake_runs;PRAGMA user_version=10;CREATE TABLE wake_runs(block INTEGER)',
    );
    db.close();
    expect(() => openDatabase(path)).toThrow(/already exists/);
    db = new DatabaseSync(path);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(10);
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='wake_policy'").get(),
    ).toBeUndefined();
    db.exec('DROP TABLE wake_runs');
    db.close();
    db = openDatabase(path);
    expect(repositories(db).logs.get(log.id)).toEqual({
      ...log,
      pregnancy_context: null,
      declined_json: [],
      cravings: null,
    });
    expect(db.prepare('SELECT count(*) n FROM preparations').get()?.n).toBe(0);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
