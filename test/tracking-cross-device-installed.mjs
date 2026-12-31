import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { androidJourney } from './android-journey-harness.mjs';
import { appleBriefSimulator, withJournal } from './installed-brief-harness.mjs';

test('pausing estimates on Apple retires the estimate already open on Android', async (t) => {
  await checkTracking(t, false);
});

test('an interrupted Android refresh after an Apple pause preserves the unsent question through retry', async (t) => {
  await checkTracking(t, true);
});

async function checkTracking(t, interrupt) {
  const apple = appleBriefSimulator();
  let blocked = false;
  let dropped = 0;
  let recovered = false;
  const disconnect = (method, path) => {
    if (method !== 'GET') return false;
    if (blocked && path.startsWith('/api/history?')) blocked = false;
    if (path !== '/api/state') return false;
    if (blocked) dropped++;
    else if (dropped) recovered = true;
    return blocked;
  };
  const { directory, exercise } = await androidJourney(t, interrupt ? { disconnect } : {});
  const updates = new EventEmitter();
  const method = interrupt ? 'retryAfterInterruptedUpdate' : 'waitForOtherDevice';
  const results = await exercise('TrackingHistoryTest#' + method, {
    observe(method, path) {
      if (method === 'POST' && path === '/api/companion/chat') updates.emit('question');
      if (interrupt && method === 'POST' && path === '/api/logs') blocked = true;
    },
    async peer() {
      await once(updates, 'question', { signal: AbortSignal.timeout(30000) });
      await apple.exercise('testPauseEstimateFromAnotherDevice');
    },
  });
  assert.equal(results.size, 1);
  if (interrupt) {
    assert.ok(dropped > 0);
    assert.ok(recovered);
  }
  withJournal(directory, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM pregnancies').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM cycle_periods').get().n, 1);
    assert.ok(db.prepare('SELECT cycle_hold FROM profile').get().cycle_hold);
    const sources = db
      .prepare(
        `
      SELECT e.kind,e.tracking_revision AS saved,s.tracking_revision AS active,e.origin
      FROM entry_sources e JOIN schedule_versions s ON s.profile_id=e.profile_id
      WHERE e.kind IN ('period','log','conversation') AND e.removed_at IS NULL
      ORDER BY e.kind`,
      )
      .all();
    assert.deepEqual(
      sources.map((s) => s.kind),
      ['conversation', 'log', 'period'],
    );
    assert.equal(sources[2].origin, 'android');
    assert.equal(sources[1].origin, 'ios');
    assert.equal(sources[1].saved, sources[1].active);
    assert.ok(sources[0].saved < sources[0].active);
  });
  t.diagnostic(
    'Both installed clients opened the earlier estimate in History. The same account retained its period and one screening answer.',
  );
}
