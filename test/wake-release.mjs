import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ownerHarness } from './owner-harness.mjs';
import { openOwnerStore } from '../src/personal/store.ts';
import { repositories } from '../src/storage/repositories.ts';
import { schedulePainCheck } from '../src/domain/scheduler.ts';
import { log } from './fixtures.ts';

async function owner(t) {
  const h = await ownerHarness(t);
  h.env.HERSPACE_WAKE_ALLOCATION = randomUUID();
  h.env.HERSPACE_WAKE_RESERVE_CENTS = '250';
  assert.equal(h.run(['--provision']).status, 0);
  const db = openOwnerStore(h.env.HERSPACE_DB_PATH, h.binding);
  t.after(() => db.close());
  const store = repositories(db);
  const setup = () => {
    db.prepare("INSERT INTO profile_setup VALUES('owner',NULL,?)").run(new Date().toISOString());
    store.profiles.update('owner', { quiet_hours_end: '22:00' });
  };
  function pain(age) {
    const created_at = new Date(Date.now() - age).toISOString();
    const id = randomUUID();
    store.logs.create({
      ...log,
      id,
      profile_id: 'owner',
      created_at,
      log_date: created_at.slice(0, 10),
      pain_level: 6,
    });
    schedulePainCheck(store, 'owner', id, created_at);
    return 'owner:relief_checkin:' + id;
  }
  const wake = () => {
    const result = h.run(['--scheduled']);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(h.binding.owner));
  };
  return { ...h, db, store, setup, pain, wake };
}
test('cold command prepares an eligible occurrence exactly once and expires old prompts with no client or service', async (t) => {
  const { db, setup, pain, store, wake } = await owner(t);
  wake();
  assert.equal(db.prepare('SELECT count(*) n FROM wake_runs').get().n, 0);
  setup();
  const id = pain(7_220_000);
  const stale = pain(27 * 3_600_000);
  const due = store.reminders.get(id).due_at;
  const missed = Date.now() - 3600000;
  db.prepare(
    "INSERT INTO wake_runs(id,scheduled,observed,budget_ms,state) VALUES(?,?,?,40000,'started')",
  ).run(randomUUID(), missed, missed);
  wake();
  const time = Date.now();
  const run = db.prepare("SELECT * FROM wake_runs WHERE state='prepared'").get();
  assert.ok(run);
  assert.ok(run.observed >= run.scheduled && run.observed - run.scheduled < 15 * 60_000);
  assert.equal(run.scheduled % 900000, 0);
  assert.ok(run.observed <= run.finished && run.finished <= time);
  assert.equal(run.expired, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM wake_runs WHERE state='interrupted'").get().n, 1);
  const result = store.reminders.get(id);
  assert.equal(result.status, 'delivered');
  assert.ok(!store.reminders.get(stale));
  const prepared = db
    .prepare("SELECT * FROM preparations WHERE due=? AND run=? AND status='prepared'")
    .get(Date.parse(due), run.id);
  assert.equal(prepared.source_revision, 1);
  assert.equal(prepared.destination, 'private-reminders');
  assert.equal(prepared.lease, null);
  assert.equal(prepared.provider_budget_cents, 0);
  assert.equal(prepared.attempt_budget, 3);
  assert.ok(
    prepared.claimed >= run.observed &&
      prepared.reconciled >= prepared.claimed &&
      prepared.reconciled <= run.finished,
  );
  const iso = (n) => new Date(n).toISOString();
  t.diagnostic(
    JSON.stringify({
      nominal: iso(run.scheduled),
      due,
      observed: iso(run.observed),
      reconciled: iso(prepared.reconciled),
      finished: iso(run.finished),
    }),
  );
  wake();
  assert.equal(store.reminders.get(id).delivered_at, result.delivered_at);
  assert.equal(
    db.prepare('SELECT count(*) n FROM preparations WHERE occurrence=?').get(prepared.occurrence).n,
    1,
  );
  assert.equal(db.prepare('SELECT sum(expired) n FROM wake_runs').get().n, 1);
  assert.equal(
    db.prepare("SELECT sum(attempts) n FROM rights.service_meters WHERE service='wake'").get().n,
    3,
  );
  const preparedCount = db.prepare('SELECT sum(attempts) n FROM preparations').get().n;
  assert.ok(preparedCount > 0);
  assert.equal(
    db
      .prepare("SELECT sum(attempts) n FROM rights.service_meters WHERE service='preparation'")
      .get().n,
    preparedCount,
  );
  assert.ok(!store.reminders.get(stale));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
test('a wake cannot bypass the pinned budget, exact command, authority or closure', async (t) => {
  const { db, setup, run } = await owner(t);
  setup();
  for (const change of [
    { HERSPACE_WAKE_ALLOCATION: randomUUID() },
    { HERSPACE_WAKE_RESERVE_CENTS: '251' },
    { HERSPACE_WAKE_ALLOCATION: undefined, HERSPACE_WAKE_RESERVE_CENTS: undefined },
    { HERSPACE_SERVICE_END: new Date(Date.now() - 1).toISOString() },
    { HERSPACE_CLOCK: 'now' },
  ]) {
    assert.equal(run(['--scheduled'], change).status, 1);
  }
  assert.equal(run(['--scheduled', 'now']).status, 1);
  db.exec('UPDATE service_authority SET disabled=1');
  assert.equal(run(['--scheduled']).status, 1);
  db.exec('UPDATE service_authority SET disabled=0;INSERT INTO closed_owner VALUES(1)');
  assert.equal(run(['--scheduled']).status, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM wake_runs').get().n, 0);
});
test('an open service tells authorized listeners to refresh after a separate wake commits', async (t) => {
  const h = await owner(t);
  h.setup();
  await h.start();
  const response = await h.call('/api/events?schedule=1');
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  try {
    await reader.read();
    const id = h.pain(7220000);
    h.wake();
    let body = '';
    while (!body.includes('event: schedule_changed') || !body.includes('event: history_changed')) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      body += new TextDecoder().decode(value);
    }
    assert.ok(!body.includes(id));
    assert.equal(h.store.reminders.get(id).status, 'delivered');
  } finally {
    await reader.cancel();
  }
  await h.stop();
});
