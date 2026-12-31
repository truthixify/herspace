import assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidJourney } from './android-journey-harness.mjs';
import { withJournal } from './installed-brief-harness.mjs';

function inspectTracking(directory, resumed) {
  return withJournal(directory, (db) => {
    const profile = db.prepare('SELECT id, mode, cycle_hold FROM profile').get();
    assert.equal(profile.mode, 'cycle');
    assert.equal(Boolean(profile.cycle_hold), !resumed);
    assert.equal(db.prepare('SELECT count(*) AS n FROM pregnancies').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM cycle_periods').get().n, 0);
    const rows = db
      .prepare(
        `SELECT l.id, l.pregnancy_context, l.symptoms_json, l.pain_level, e.origin, e.revision,
          r.source_revision, r.event_id FROM daily_logs l
       JOIN entry_sources e ON e.profile_id=l.profile_id AND e.source_id=l.id
       JOIN write_receipts r ON r.profile_id=l.profile_id AND r.source_id=l.id
       WHERE l.profile_id=? AND e.episode_id IS NULL AND e.removed_at IS NULL AND e.kind='log'
       ORDER BY l.rowid`,
      )
      .all(profile.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, resumed ? 2 : 1);
    assert.equal(rows.length, resumed ? 2 : 1);
    assert.ok(
      rows.every(
        (row) => row.revision === 1 && row.source_revision === 1 && row.origin === 'android',
      ),
    );
    assert.equal(rows[0].pregnancy_context, 'uncertain');
    assert.deepEqual(JSON.parse(rows[0].symptoms_json), ['spotting']);
    const notice = db
      .prepare('SELECT action,read_at FROM safety_notices WHERE profile_id=?')
      .get(profile.id);
    assert.ok(notice);
    assert.equal(Boolean(notice.action), !resumed);
    assert.equal(Boolean(notice.read_at), resumed);
    if (resumed) {
      assert.equal(rows[1].pregnancy_context, 'recent');
      assert.equal(rows[1].pain_level, 0);
      assert.notEqual(rows[0].event_id, rows[1].event_id);
    }
    return rows[0];
  });
}

test('Android pauses the current estimate and opens the original reply in History', async (t) => {
  const { directory, exercise } = await androidJourney(t);
  await exercise('TrackingHistoryTest#pauseAndOpenEarlierMessage');
  withJournal(directory, (db) => {
    assert.ok(db.prepare('SELECT cycle_hold FROM profile').get().cycle_hold);
    assert.equal(db.prepare('SELECT count(*) n FROM pregnancies').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 1);
    const original = db
      .prepare(
        `SELECT c.reply_text, c.audio_available,
      e.tracking_revision AS prior, s.tracking_revision AS active
      FROM conversations c JOIN entry_sources e ON e.source_id=c.id AND e.profile_id=c.profile_id
      JOIN schedule_versions s ON s.profile_id=c.profile_id`,
      )
      .all();
    assert.equal(original.length, 1);
    assert.match(original[0].reply_text, /Your next period is estimated for \d{4}-\d\d-\d\d/);
    assert.equal(original[0].audio_available, 0);
    assert.ok(original[0].prior < original[0].active);
  });
});

test('Android retains a pregnancy warning and replays a lost acknowledgement without duplicating the entry or switching modes', async (t) => {
  const { directory, exercise } = await androidJourney(t);
  const interrupted = await exercise('TrackingJourneyTest#saveWhileReplyIsLost', {
    loseLogReplies: true,
  });
  const before = inspectTracking(directory, false);
  assert.ok(interrupted.has(before.event_id));
  t.diagnostic(
    'Service accepted a single check-in and paused estimates. The device showed a pending save and urgent guidance in place of the ring.',
  );
  const resumed = await exercise('TrackingJourneyTest#resolveAndResume');
  assert.ok(resumed.has(before.event_id), 'The phone must retry the original event on relaunch.');
  assert.equal(resumed.size, 2);
  const after = inspectTracking(directory, true);
  assert.deepEqual(before, after);
  t.diagnostic(
    'One original receipt after retry. Explicit resumption and past-year answer preserved cycles without creating a period.',
  );
});
