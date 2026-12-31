import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';

const path = 'relief/sessions';
const step = async (client, body, status = 200, event = randomUUID()) => {
  const result = await client.captured(path, body, event);
  assert.equal(result.status, status);
  if (status === 200) {
    assert.equal(result.body.receipt.clientEventId, event);
    assert.equal(result.body.receipt.entryId, result.body.timer.id);
    assert.equal(result.body.timer.id, result.body.session.id);
  }
  return result.body;
};
const start = { action: 'start', activity_id: 'slow-breath' };
const transition = (action, { timer: { id, revision } }, fields = {}) => ({
  action,
  id,
  revision,
  ...fields,
});
const state = async (client) => (await client.send('state')).body;
async function run(t) {
  const s = await privateServices(t),
    a = await s.account();
  assert.equal(
    (
      await a.web.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  return { s, a, db, web: a.web, phone: a.client('ios'), tablet: a.client('android') };
}

test('racing starts, paused duration, explicit takeover, stale controllers and late repeated completion', async (t) => {
  const { web, phone, tablet, db } = await run(t);
  const original = await Promise.all([
    step(web, { ...start, pain_before: 0 }),
    step(phone, { ...start, pain_before: 7 }),
  ]);
  const first = original.find((row) => row.accepted),
    peer = original.find((row) => row.existing);
  assert.equal(first.timer.id, peer.timer.id);
  assert.equal(peer.session.pain_before, first.session.pain_before);
  assert.equal(peer.timer.here, false);
  const [here, other] = original[0].existing ? [phone, web] : [web, phone];
  assert.equal((await state(here)).activeCare.timer.here, true);
  assert.equal((await state(other)).activeCare.timer.here, false);
  assert.equal(
    db.prepare('SELECT origin FROM entry_sources WHERE kind=?').get('care').origin,
    here.channel,
  );
  await step(other, transition('pause', first), 409);
  const paused = await step(here, transition('pause', first));
  assert.equal(paused.timer.state, 'paused');
  assert.ok(paused.timer.elapsedMs > 0);
  const extra = await step(here, transition('extend', paused));
  assert.equal(extra.timer.durationMs, 120000);
  assert.equal(extra.timer.elapsedMs, paused.timer.elapsedMs);
  await step(here, transition('resume', paused), 412);
  const takeover = await step(other, transition('handoff', extra));
  assert.equal(takeover.timer.state, 'paused');
  assert.equal(takeover.timer.elapsedMs, paused.timer.elapsedMs);
  const running = await step(other, transition('resume', takeover));
  await step(here, transition('stop', running), 409);
  const stopped = await step(other, transition('stop', running));
  assert.ok(stopped.timer.elapsedMs > paused.timer.elapsedMs);
  const moved = await step(tablet, transition('handoff', stopped));
  assert.equal(moved.timer.state, 'stopped');
  const event = randomUUID();
  const finished = transition('complete', moved, { occurredAt: new Date().toISOString() });
  const final = await step(tablet, finished, 200, event);
  assert.equal(final.session.pain_after, null);
  assert.equal(final.session.helped, null);
  assert.equal(final.timer.elapsedMs, stopped.timer.elapsedMs);
  assert.equal(final.timer.state, 'completed');
  assert.equal((await step(tablet, finished, 200, event)).receipt.replayed, true);
  await step(tablet, { ...finished, helped: 1 }, 409, event);
  await step(tablet, finished, 409);
  assert.equal((await state(here)).activeCare, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM relief_sessions').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM provider_jobs').get().n, 0);
  t.diagnostic(
    'Accepted elapsed milliseconds at pause, extension, stop and completion ' +
      [paused, extra, stopped, final].map((x) => x.timer.elapsedMs).join(', '),
  );
});

test('ineligible context suspends the original timer. Earlier notes survive, including cancellation, without a completed outcome', async (t) => {
  const { web, phone } = await run(t);
  const warm = await step(web, { action: 'start', activity_id: 'heat-wrap' });
  await step(web, transition('extend', warm), 409);
  const id = warm.session.id;
  const update = await web.send('history/care/' + id, {
    method: 'PATCH',
    headers: { 'if-match': '"1"' },
    body: { notes: 'Keep my own wording' },
  });
  assert.equal(update.status, 200);
  await step(web, transition('complete', warm, { notes: 'stale' }), 412);
  const pregnancy = await phone.captured('pregnancies', {});
  assert.equal(pregnancy.status, 200);
  const current = await state(web),
    episodeId = current.episodeId;
  assert.equal(current.activeCare.timer.state, 'paused');
  assert.equal(current.activeCare.eligible, false);
  assert.equal(current.activeCare.session.notes, 'Keep my own wording');
  for (const next of ['resume', 'extend', 'handoff', 'complete'])
    await step(phone, transition(next, current.activeCare, { episodeId }), 409);
  const cancelled = await step(phone, transition('cancel', current.activeCare, { episodeId }));
  assert.equal(cancelled.timer.state, 'cancelled');
  const history = (await web.send('history?kind=care')).body.items;
  assert.equal(history.length, 1);
  assert.equal(history[0].timer.state, 'cancelled');
  assert.equal(history[0].value.notes, 'Keep my own wording');
  assert.equal(history[0].value.completed_at, null);
  assert.equal((await state(web)).activeCare, null);
  await step(web, { ...start, episodeId });
});

test('ratings are authored, current and reversible. Urgent notes interrupt timers and cannot feed assisted care', async (t) => {
  const { web, phone, db } = await run(t);
  const record = async (outcome) => {
    const first = await step(web, { ...start, pain_before: 9 });
    assert.equal(first.safety.level, 'caution');
    return step(web, transition('complete', first, outcome));
  };
  await record({ helped: 1, pain_after: 2 });
  const useful = (await state(phone)).care[0];
  assert.equal(useful.id, start.activity_id);
  assert.match(useful.reason, /reported this helped/);
  const unhelpful = await record({ helped: -1, pain_after: 0 });
  const blank = await record({});
  assert.equal(blank.session.helped, null);
  const subdued = await state(phone);
  const less = subdued.care.at(-1);
  assert.equal(less.id, start.activity_id);
  assert.match(less.reason, /no rating/);
  assert.match(less.reason, /didn’t help/);
  assert.equal(less.outcomeId, unhelpful.session.id);
  assert.ok(!subdued.suggestions.some((a) => a.id === start.activity_id));
  const corrected = await phone.send('history/care/' + unhelpful.session.id, {
    method: 'PATCH',
    headers: { 'if-match': '"1"' },
    body: { helped: 0 },
  });
  assert.equal(corrected.status, 200);
  assert.match((await state(web)).care.find((a) => a.id === start.activity_id).reason, /unsure/);
  const prior = await step(web, start);
  const warning = await phone.captured('logs', { symptoms: ['chest_pain'] });
  assert.equal(warning.body.safetyLevel, 'urgent');
  assert.equal((await state(web)).activeCare, null);
  await step(web, transition('complete', prior), 409);
  const notice = (await state(phone)).safetyNotice;
  assert.equal(
    (await web.send('safety/read', { method: 'POST', body: { id: notice.id } })).status,
    200,
  );
  const suspended = (await state(web)).activeCare;
  assert.equal(suspended.timer.state, 'paused');
  const report = await step(web, transition('complete', suspended, { notes: 'I have chest pain' }));
  assert.equal(report.safety.level, 'urgent');
  assert.equal(report.memoryStatus, 'off');
  assert.equal(db.prepare('SELECT count(*) AS n FROM provider_jobs').get().n, 0);
  assert.deepEqual((await state(phone)).care, []);
});

test('personal process restarts preserve the pause and stop. A lost finish response recovers only its original receipt', async (t) => {
  const { a, phone, web, db } = await run(t);
  const restart = async () => {
    await a.service.stop();
    await a.service.start();
  };
  const started = await step(phone, start);
  const paused = await step(phone, transition('pause', started));
  await restart();
  const restored = (await state(web)).activeCare;
  assert.equal(restored.timer.elapsedMs, paused.timer.elapsedMs);
  assert.equal(restored.timer.id, started.session.id);
  assert.equal(restored.timer.here, false);
  const resumed = await step(phone, transition('resume', paused));
  const stopped = await step(phone, transition('stop', resumed));
  await restart();
  const same = (await state(phone)).activeCare;
  assert.equal(same.timer.elapsedMs, stopped.timer.elapsedMs);
  assert.equal(same.timer.state, 'stopped');
  assert.equal(same.timer.here, true);
  const complete = transition('complete', same, {
      helped: 0,
      pain_after: 0,
      occurredAt: new Date().toISOString(),
    }),
    event = randomUUID();
  const accepted = await step(phone, complete, 200, event);
  await restart();
  const retried = await step(phone, complete, 200, event);
  assert.equal(retried.receipt.replayed, true);
  assert.equal(retried.receipt.entryId, accepted.receipt.entryId);
  assert.equal(retried.receipt.receivedAt, accepted.receipt.receivedAt);
  assert.equal(retried.timer.elapsedMs, stopped.timer.elapsedMs);
  assert.equal(retried.session.helped, 0);
  assert.equal(retried.session.pain_after, 0);
  assert.equal((await state(web)).activeCare, null);
  assert.equal(db.prepare('SELECT count(*) AS count FROM relief_sessions').get().count, 1);
});

test('a context change on a second device pauses an ineligible activity and blocks stale timer commands', async (t) => {
  const { web, phone, tablet } = await run(t);
  const warm = await step(phone, { action: 'start', activity_id: 'heat-wrap' });
  assert.equal(warm.timer.state, 'running');
  const log = await tablet.captured('logs', {
    pregnancy_context: 'recent',
    free_text: 'Resting this afternoon',
  });
  assert.equal(log.status, 200);
  const now = await state(web);
  assert.equal(now.cycleEnabled, true);
  assert.equal(now.episode, null);
  assert.equal(now.activeCare.timer.state, 'paused');
  assert.equal(now.activeCare.timer.revision, warm.timer.revision + 1);
  assert.equal(now.activeCare.eligible, false);
  assert.ok(now.care.length && now.care.every((a) => a.pregnancySafe));
  assert.ok(!now.suggestions.some((a) => a.id === 'heat-wrap'));
  await step(phone, transition('complete', warm, { notes: 'Old activity' }), 409);
  await step(phone, transition('resume', now.activeCare), 409);
  await step(phone, transition('cancel', now.activeCare));
  assert.equal((await state(tablet)).activeCare, null);
});

test('care requests can only narrow activity eligibility and raise warning levels without writing a screening answer', async (t) => {
  const { web, phone, tablet, db } = await run(t);
  const day = (await state(web)).date;
  assert.equal(
    (await web.captured('periods', { start_date: day, flow_intensity: 'light' })).status,
    200,
  );
  await step(phone, { action: 'start', activity_id: 'heat-wrap', excludeCyclePhase: true }, 400);
  assert.equal((await state(tablet)).activeCare, null);
  const session = await step(phone, { ...start, excludeCyclePhase: true });
  assert.equal(session.session.phase_or_trimester, 'cycle');
  const event = randomUUID();
  const feedback = transition('complete', session, {
    minimumLevel: 'urgent',
    occurredAt: new Date().toISOString(),
  });
  const finished = await step(phone, feedback, 200, event);
  assert.equal(finished.safety.level, 'urgent');
  assert.equal(finished.memoryStatus, 'off');
  const read = await state(tablet);
  assert.equal(read.safetyNotice.action, 'emergency');
  assert.equal(read.episode, null);
  assert.equal(read.cycleEnabled, true);
  assert.equal(read.todayLog, null);
  assert.equal(read.currentOrRecentPregnancy, false);
  assert.equal((await step(phone, feedback, 200, event)).receipt.replayed, true);
  await step(phone, { ...feedback, minimumLevel: 'normal' }, 409, event);
  assert.equal((await web.send('safety/read', { body: { id: read.safetyNotice.id } })).status, 200);
  const second = await step(web, start);
  assert.equal(second.session.phase_or_trimester, 'menstrual');
  const warning = await step(
    web,
    transition('complete', second, {
      minimumLevel: 'normal',
      notes: 'I have chest pain',
      currentOrRecentPregnancy: false,
    }),
  );
  assert.equal(warning.safety.level, 'urgent');
  assert.equal((await state(phone)).safetyNotice.action, 'emergency');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM provider_jobs').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM relief_sessions').get().n, 2);
});
