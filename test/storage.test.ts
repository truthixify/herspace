import { removeTrackingColumns, removeTrackingRevisions } from './previous-tracking-schema.js';
import { sourceMatches, trackingFor } from '../src/storage/episodes.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, legacyGateway } from '../src/config.js';
import { openDatabase, transaction } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import {
  profile,
  period,
  log,
  session,
  conversation,
  record,
  reminder,
  trace,
} from './fixtures.js';

describe('runtime settings', () => {
  it('defaults to local preview, allows only Sprites gateways and ignores provider secrets', () => {
    const config = loadConfig({ BOX_ACCESS_TOKEN: 'synthetic' });
    expect(config).toMatchObject({
      PORT: 8080,
      HERSPACE_BIND_HOST: '0.0.0.0',
      HERSPACE_GATEWAY_BASE_URL: 'http://sprite.internal/v1/gateway',
      HERSPACE_DB_PATH: './data/herspace.db',
      HERSPACE_CONNECTOR_MODE: 'preview',
      HERSPACE_PINECONE_INDEX: 'herspace-memory',
    });
    expect(loadConfig({ HERSPACE_BIND_HOST: '127.0.0.1' }).HERSPACE_BIND_HOST).toBe('127.0.0.1');
    expect(config).not.toHaveProperty('BOX_ACCESS_TOKEN');
    expect(loadConfig({ HERSPACE_GATEWAY_BASE_URL: legacyGateway }).HERSPACE_GATEWAY_BASE_URL).toBe(
      legacyGateway,
    );
  });
  it.each([
    { HERSPACE_BIND_HOST: 'example.org' },
    { PORT: '0' },
    { PORT: '65536' },
    { PORT: 'a' },
    { HERSPACE_CONNECTOR_MODE: 'test' },
    { HERSPACE_CONNECTOR_MODE: 'live' },
    { HERSPACE_GATEWAY_BASE_URL: 'https://example.org' },
    { HERSPACE_BOX_CONN_ID: '../' },
  ])('rejects invalid configuration %o', (env) => {
    expect(() => loadConfig(env)).toThrow();
  });
});

describe('SQLite store', () => {
  it('round-trips all tables, persists updates and deletes, and safely repeats migrations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'herspace-'));
    const path = join(dir, 'nested', 'state.db');
    let db = openDatabase(path);
    try {
      let store = repositories(db);
      expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
      expect(() => store.periods.create(period)).toThrow(/foreign key/i);
      store.profiles.create(profile);
      store.periods.create(period);
      store.logs.create(log);
      store.sessions.create(session);
      store.conversations.create(conversation);
      store.records.create(record);
      store.reminders.create(reminder);
      store.traces.create(trace);
      expect(() => store.profiles.delete(profile.id)).toThrow(/foreign key/i);
      expect(() => store.logs.update(log.id, { pain_level: 11 })).toThrow();
      expect(store.logs.list({ profile_id: 'someone-else' })).toEqual([]);
      expect(store.logs.list({ profile_id: profile.id })).toEqual([
        { ...log, pregnancy_context: null, declined_json: [], cravings: null },
      ]);
      const expected = {
        profiles: {
          ...profile,
          tracking_preference: null,
          cycle_confirmed_at: null,
          cycle_hold: null,
          display_name: 'Ada',
        },
        periods: { ...period, notes: 'updated' },
        logs: {
          ...log,
          pregnancy_context: null,
          declined_json: [],
          cravings: null,
          symptoms_json: ['fatigue'],
        },
        sessions: { ...session, pain_after: 2 },
        conversations: { ...conversation, cited_record_ids_json: ['record'] },
        records: { ...record, pinecone_synced: 1 },
        reminders: { ...reminder, status: 'acknowledged' },
        traces: { ...trace, latency_ms: 18 },
      };
      store.profiles.update(profile.id, { display_name: 'Ada' });
      store.periods.update(period.id, { notes: 'updated' });
      store.logs.update(log.id, { symptoms_json: ['fatigue'] });
      store.sessions.update(session.id, { pain_after: 2 });
      store.conversations.update(conversation.id, { cited_record_ids_json: ['record'] });
      store.records.update(record.id, { pinecone_synced: 1 });
      store.reminders.update(reminder.id, { status: 'acknowledged' });
      store.traces.update(trace.id, { latency_ms: 18 });
      db.close();
      db = openDatabase(path);
      store = repositories(db);
      for (const key of Object.keys(store).reverse() as (keyof typeof store)[]) {
        const repo = store[key];
        const row = expected[key];
        expect(repo.get(row.id)).toEqual(row);
        expect(repo.list()).toEqual([row]);
        expect(repo.delete(row.id)).toBe(true);
        expect(repo.delete(row.id)).toBe(false);
      }
      db.close();
      db = openDatabase(path);
      for (const repo of Object.values(repositories(db))) expect(repo.list()).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true });
    }
  });
  it('rolls back the entire write on failure', () => {
    const db = openDatabase(':memory:');
    const store = repositories(db);
    try {
      expect(() =>
        transaction(db, () => {
          store.profiles.create(profile);
          store.profiles.create(profile);
        }),
      ).toThrow();
      expect(store.profiles.list()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

it('restores a prior same-day change of settings without merging earlier and later evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'herspace-settings-'));
  const path = join(dir, 'state.db');
  let db = openDatabase(path);
  try {
    const store = repositories(db);
    store.profiles.create({
      ...profile,
      tracking_preference: 'wellbeing',
      cycle_confirmed_at: '2026-12-28T11:59:00.000Z',
    });
    store.periods.create(period);
    store.sessions.create(session);
    store.conversations.create(conversation);
    const other = store.profiles.create({ ...profile, id: 'second' });
    store.logs.create({ ...log, profile_id: other.id });
    db.exec(removeTrackingRevisions + 'PRAGMA user_version = 29;');
    db.close();
    db = openDatabase(path);
    const saved = repositories(db);
    const current = trackingFor(saved, saved.profiles.get(profile.id)!, log.log_date);
    expect(current.status).toBe('wellbeing');
    expect(sourceMatches(saved, profile.id, session.id, current, true)).toBe(false);
    expect(sourceMatches(saved, profile.id, conversation.id, current, true)).toBe(true);
    expect(saved.sessions.get(session.id)).toEqual(session);
    expect(saved.periods.get(period.id)).toEqual(period);
    expect(saved.conversations.get(conversation.id)).toEqual(conversation);
    expect(sourceMatches(saved, profile.id, log.id, current, true)).toBe(false);
    expect(
      sourceMatches(saved, other.id, log.id, trackingFor(saved, other, log.log_date), true),
    ).toBe(true);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('upgrades a prior wellbeing setup without inferring pregnancy from an old record or losing period history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'herspace-upgrade-'));
  const path = join(dir, 'state.db');
  let db = openDatabase(path);
  try {
    const store = repositories(db);
    store.profiles.create(profile);
    store.periods.create(period);
    store.logs.create({ ...log, symptoms_json: ['spotting'] });
    db.prepare('INSERT INTO profile_setup VALUES(?,?,?)').run(
      profile.id,
      'wellbeing',
      profile.created_at,
    );
    db.exec(`
      ${removeTrackingColumns}
      PRAGMA user_version = 28;
    `);
    db.close();
    db = openDatabase(path);
    const migrated = repositories(db);
    expect(migrated.profiles.get(profile.id)).toMatchObject({
      ...profile,
      tracking_preference: 'wellbeing',
      cycle_hold: null,
    });
    expect(migrated.periods.get(period.id)).toEqual(period);
    expect(migrated.logs.get(log.id)).toMatchObject({
      ...log,
      symptoms_json: ['spotting'],
      pregnancy_context: null,
    });
    expect(db.prepare('SELECT count(*) n FROM pregnancies').get()?.n).toBe(0);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
