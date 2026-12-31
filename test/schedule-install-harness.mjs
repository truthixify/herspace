import '../src/demo/enable.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalEnvironments } from '../src/access/environments.ts';
import { createLocalAccess } from '../src/access/service.ts';
import { openDatabase, transaction } from '../src/storage/db.ts';
import { repositories } from '../src/storage/repositories.ts';
import { lastSchedule } from '../src/domain/schedule.ts';
import { recurring, schedulePainCheck } from '../src/domain/scheduler.ts';
import { log } from './fixtures.ts';
import { addDays, localTime } from '../src/domain/dates.ts';

function twoNotices(db, store) {
  const start = new Date();
  const timezone = Intl.supportedValuesOf('timeZone').find((zone) =>
    localTime(start, zone).time.startsWith('13:'),
  );
  assert.ok(timezone);
  const day = localTime(start, timezone).date;
  const profile = store.profiles.update('owner', {
    timezone,
    last_period_start: addDays(day, -26),
  });
  db.prepare('INSERT INTO profile_setup VALUES(?,?,?)').run('owner', 'cycle', start.toISOString());
  const rows = [
    ...recurring(start, store, profile, new Date(+start + 7 * 86400000).toISOString()).values(),
  ];
  for (const [kind, seconds] of [
    ['hydration', 24],
    ['period_upcoming', 30],
  ]) {
    const planned = rows.find((row) => row.kind === kind);
    assert.ok(planned);
    store.reminders.create({
      ...planned,
      status: 'snoozed',
      due_at: new Date(+start + seconds * 1000).toISOString(),
    });
  }
  return timezone;
}

export async function heavySchedule(port, observed = () => {}, notices = false) {
  const directory = mkdtempSync(join(tmpdir(), 'herspace-schedule-'));
  let db;
  const sample = [];
  const sources = [];
  class Loaded extends LocalEnvironments {
    async prepare(id) {
      await super.prepare(id);
      if (db) return 'ready';
      db = openDatabase(join(this.directory, id + '.db'));
      const store = repositories(db);
      transaction(db, () => {
        // Keep ordinary routine boundaries out of the eight cancellations measured by this run.
        const timezone = notices
          ? twoNotices(db, store)
          : [9, 17].includes(new Date().getUTCHours())
            ? 'Asia/Tokyo'
            : 'UTC';
        store.profiles.update('owner', {
          quiet_hours_start: '00:00',
          quiet_hours_end: '00:00',
          timezone,
        });
        for (let i = 0; i < 68; i++) {
          const id = randomUUID(),
            at = new Date(Date.now() - (110 - i) * 60000).toISOString();
          store.logs.create({
            ...log,
            id,
            profile_id: 'owner',
            pain_level: 7,
            created_at: at,
            log_date: localTime(new Date(at), timezone).date,
          });
          schedulePainCheck(store, 'owner', id, at);
          sources.push(id);
        }
      });
      return 'ready';
    }
    async forward(id, req, res, grant) {
      await super.forward(id, req, res, grant);
      if (req.url !== '/api/reminders/applied' || res.statusCode !== 200) return;
      const plan = lastSchedule(db, 'owner');
      const pending = db
        .prepare('SELECT marker FROM device_occurrences WHERE ended_at IS NULL')
        .all()
        .map((r) => r.marker);
      sample.push({
        pending,
        earlyWithdrawal: db
          .prepare(
            `SELECT count(*) AS n FROM device_occurrences d JOIN schedule_occurrences s
           ON s.profile_id=d.profile_id AND s.marker=d.marker
           WHERE s.ending='due' AND d.ended_at<s.due_at`,
          )
          .get().n,
        expected: plan.items.slice(0, 60).map((i) => i.marker),
        snoozed: plan.items.filter((i) => i.status === 'snoozed' && pending.includes(i.marker))
          .length,
        near: plan.items
          .filter((i) => pending.includes(i.marker) && Date.parse(i.dueAt) < Date.now() + 60_000)
          .map((i) => i.kind),
      });
      observed(pending.length, plan.items.length);
      if (!notices && pending.length === 60 && sources.length) {
        transaction(db, () => {
          for (const id of sources.splice(0, 8)) {
            db.prepare('UPDATE daily_logs SET pain_level=2 WHERE id=?').run(id);
            db.prepare("UPDATE reminders SET status='acknowledged' WHERE id=?").run(
              'owner:relief_checkin:' + id,
            );
          }
        });
        sources.length = 0;
      }
    }
  }
  const environments = new Loaded(join(directory, 'spaces'), () => new Date());
  const app = createLocalAccess({ directory, environments });

  async function close() {
    await app.close();
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
  try {
    app.server.listen(port, '127.0.0.1');
    await once(app.server, 'listening');
  } catch (error) {
    await close();
    throw error;
  }
  return { close, sample };
}
export function verifyRenewal(sample) {
  const reports = sample.filter((s) => s.pending.length > 0);
  assert.ok(reports.length >= 2);
  for (const report of reports) {
    assert.equal(report.pending.length, 60);
    assert.deepEqual(new Set(report.pending), new Set(report.expected));
  }
  const original = new Set(reports[0].pending);
  assert.equal(reports.at(-1).pending.filter((m) => !original.has(m)).length, 8);
  assert.equal(sample.at(-1).pending.length, 0);
}
