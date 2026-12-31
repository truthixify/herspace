import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { verifiedClient } from './route-harness.mjs';
import { qualify } from './partner-harness.mjs';
import { planner } from './appointments-harness.mjs';
import { indexAccount, untilValue } from './index-harness.mjs';

async function ask(v, text = 'What helped my cramps last time?', client = v.a.web) {
  const response = await client.send('companion/chat', { body: { text } });
  assert.equal(response.status, 200, response.body.error);
  return response.body;
}
const sourceOf = async (v, id) => (await v.state()).conversations.find((c) => c.id === id);

test('a last-session question reads one verified Care revision and keeps symptom searches separate', async (t) => {
  const [v] = await indexAccount(t);
  const { id } = await v.outcome({ notes: 'For cramps' });
  await v.wait(id);
  const saved = v.copy(id);
  assert.equal(saved.retrieved_at, null);
  const reads = v.calls('fetch').length;
  const question = 'What helped last time?';
  const answer = await ask(v, question);
  assert.equal(v.calls('search').length, 0);
  assert.equal(v.calls('fetch').length, reads + 1);
  assert.deepEqual(v.calls('fetch').at(-1).body.ids, [saved.remote_id]);
  assert.ok(v.copy(id).retrieved_at);
  assert.equal(answer.lookup.route, 'memory');
  assert.equal(answer.lookup.source.id, id);
  assert.equal(answer.lookup.basis, 'helped');
  assert.equal(answer.memoryCitations[0].match, 'revision');
  assert.equal(answer.memoryCitations[0].score, null);
  assert.equal(answer.memoryCitations[0].snippet, answer.replyText);
  v.plan({ hidden: true });
  assert.equal((await ask(v, question)).lookup.source, null);
  v.plan({ matches: v.records().map((r) => ({ ...r, score: 0.1 })) });
  assert.equal((await ask(v)).lookup.basis, 'weak');
  assert.equal(v.calls('search').length, 1);
  assert.equal(v.calls('upsert').length, 1);
});

test('Care shares only matching symptoms with approved feedback and drops a result after a tracking change', async (t) => {
  const [v] = await indexAccount(t, 'vectors');
  const catalog = async () => {
    const response = await v.a.web.send('relief/catalog');
    assert.equal(response.status, 200, response.body.error);
    return response.body.activities;
  };
  const { log } = await v.log({ symptoms: ['cramps', 'headache'], pain_level: 3 });
  await v.wait(log.id);
  assert.ok((await catalog()).length);
  assert.equal(v.calls('query').length, 0);
  const unrelated = await v.outcome({ activity: 'slow-breath' });
  await v.wait(unrelated.id);
  const before = v.p.requests().length;
  assert.ok((await catalog()).length);
  assert.equal(v.p.requests().length, before);
  const relevant = await v.outcome({ activity: 'quiet-room' });
  await v.wait(relevant.id);
  const choices = await catalog();
  assert.equal(choices[0].id, 'quiet-room');
  const searches = v.calls('embed').filter((r) => r.body.parameters.input_type === 'query');
  assert.deepEqual(
    searches.map((r) => r.body.inputs),
    [[{ text: 'headache' }]],
  );
  assert.equal(v.calls('query').length, 1);
  assert.equal(v.copy(log.id).retrieved_at, null);
  const prior = v.copy(relevant.id).retrieved_at;
  assert.ok(prior);
  v.plan({}, { [v.origin + '/query']: { hold: true } });
  const pending = catalog();
  try {
    await untilValue(() => v.calls('query').length === 2);
    const pregnancy = await v.a.client('ios').captured('pregnancies', {});
    assert.equal(pregnancy.status, 200, pregnancy.body.error);
  } finally {
    v.proceed();
  }
  assert.equal(
    (await pending).some((a) => a.id === 'quiet-room'),
    false,
  );
  assert.equal(v.copy(relevant.id).retrieved_at, prior);
  const actions = v.p.requests().length;
  await catalog();
  assert.equal(v.p.requests().length, actions);
});

async function remove(v, id, revision) {
  const proof = await v.s.elevated(v.a, v.a.web, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision,
    cleanup: true,
  });
  const result = await v.a.web.send('history/care/' + id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
    body: { confirm: true, cleanup: true },
  });
  assert.equal(result.status, 200, result.body.error);
  return result.body.removal;
}
for (const kind of ['documents', 'vectors']) {
  test(
    kind +
      ' select the current symptom and feedback, not the first, foreign, unverified or superseded match',
    async (t) => {
      const [v, foreign] = await indexAccount(t, kind, 2);
      const one = await v.outcome({ notes: 'For cramps' });
      const two = await v.outcome({ notes: 'A headache', activity: 'quiet-room' });
      const other = await foreign.outcome({ notes: 'For cramps' });
      for (const item of [one, two]) await v.wait(item.id);
      await foreign.wait(other.id);
      const copy = v.copy(one.id);
      const ranking = v
        .records()
        .map((r) => ({ ...r, score: r.id === copy.remote_id ? 0.74 : 0.99 }));
      const selected = ranking.find((r) => r.id === copy.remote_id);
      const invalid = { ...selected, fields: { ...selected.fields, revision: 99 }, score: 1 };
      v.plan({ matches: [...ranking, invalid] });
      const answer = await ask(v);
      assert.equal(answer.lookup.route, 'memory');
      assert.equal(answer.lookup.basis, 'helped');
      assert.deepEqual(answer.lookup.source, {
        id: one.id,
        revision: copy.revision,
        date: selected.fields.recordedDate,
        title: one.body.session.activity_title,
        kind: 'care',
      });
      assert.match(answer.replyText, /7 before and 3 after/);
      assert.match(answer.replyText, /\d+, \d{4}/);
      assert.equal(answer.memoryCitations.length, 1);
      assert.equal(answer.memoryCitations[0].id, one.id);
      assert.equal(answer.memoryCitations[0].score, 0.74);
      assert.equal(answer.memoryCitations[0].snippet, answer.replyText);
      assert.equal(JSON.stringify(answer).includes(copy.remote_id), false);
      assert.deepEqual((await sourceOf(v, answer.id)).lookup, answer.lookup);
      assert.ok(v.copy(one.id).retrieved_at);
      assert.equal(foreign.copy(other.id).retrieved_at, null);
      const feedback = await v.outcome({ notes: 'For cramps', helped: -1, after: 7 });
      await v.wait(feedback.id);
      assert.match(
        v.records().find((r) => r.id === v.copy(feedback.id).remote_id).fields.text,
        /unhelpful|did not help|not helpful/,
      );
      const excluded = await ask(v);
      assert.equal(excluded.lookup.source, null);
      assert.deepEqual(excluded.memoryCitations, []);
      v.plan();
      const negative = await ask(v);
      assert.equal(negative.lookup.source.id, feedback.id);
      assert.equal(negative.lookup.basis, 'unhelpful');
      assert.match(negative.replyText, /as unhelpful/);
      assert.equal(negative.suggestedActivities.length, 0);
      const network = v.calls(kind === 'vectors' ? 'query' : 'search');
      assert.equal(network.length, 3);
      assert.equal(JSON.stringify(network).includes('What helped'), false);
    },
  );
  test(
    kind +
      ' retire prior answers on correction, remove every provider version and ignore stale results',
    async (t) => {
      const [v] = await indexAccount(t, kind);
      const { id } = await v.outcome({ notes: 'For cramps' });
      const { revision } = await v.wait(id);
      const first = await ask(v);
      assert.equal(first.lookup.source.id, id);
      const corrected = await v.a.web.send('history/care/' + id, {
        method: 'PATCH',
        headers: { 'if-match': '"' + revision + '"' },
        body: { helped: 0, pain_after: 5 },
      });
      assert.equal(corrected.status, 200, corrected.body.error);
      const current = await v.wait(id);
      assert.equal(current.revision, revision + 1);
      const retired = await sourceOf(v, first.id);
      assert.equal(retired.lookup.route, 'retired');
      assert.equal(retired.lookup.source, null);
      assert.equal(retired.audio_available, 0);
      assert.doesNotMatch(retired.reply_text, /7 before|as helpful/);
      const second = await ask(v);
      assert.equal(second.lookup.basis, 'unsure');
      assert.equal(second.lookup.source.revision, current.revision);
      assert.match(second.replyText, /7 before and 5 after/);
      const previous = v.records().filter((r) => r.fields.kind === 'relief_outcome');
      assert.equal(previous.length, 2);
      const checks = v.calls('fetch').length;
      const receipt = await remove(v, id, current.revision);
      assert.equal(receipt.active, 'removed');
      assert.equal(receipt.memory, 'verified-removed');
      assert.ok(v.calls('delete').length > 0);
      assert.ok(v.calls('fetch').length >= checks + 2);
      for (const item of previous)
        assert.equal(
          v.records().some((r) => r.id === item.id),
          false,
        );
      assert.ok(v.copy(id).removed_at);
      assert.equal((await sourceOf(v, second.id)).lookup.route, 'retired');
      v.plan({ matches: previous });
      const third = await ask(v);
      assert.equal(third.lookup.source, null);
      assert.deepEqual(third.memoryCitations, []);
      assert.doesNotMatch(third.replyText, /7 before|as helpful/);
      assert.equal((await v.a.web.send('history/care/' + id)).status, 404);
    },
  );
}
test('weak, absent and unavailable results differ from a local check when memory is off', async (t) => {
  const [v] = await indexAccount(t);
  const empty = await ask(v);
  assert.equal(empty.lookup.route, 'memory');
  assert.equal(empty.lookup.basis, 'empty');
  const { id } = await v.outcome({ notes: 'For cramps' });
  await v.wait(id);
  const hits = v.records().map((r) => ({ ...r, score: 0.02 }));
  v.plan({ matches: hits });
  const weak = await ask(v);
  assert.equal(weak.lookup.basis, 'weak');
  assert.equal(weak.lookup.source, null);
  v.plan({ searchFailure: 503 });
  const local = await ask(v);
  assert.equal(local.lookup.route, 'unavailable');
  assert.equal(local.lookup.source.id, id);
  assert.deepEqual(local.memoryCitations, []);
  v.plan();
  const actual = await ask(v);
  assert.equal(actual.lookup.route, 'memory');
  await v.permit(false);
  const calls = v.calls('search').length;
  const offline = await ask(v);
  assert.equal(offline.lookup.route, 'history');
  assert.equal(offline.lookup.source.id, id);
  assert.deepEqual(offline.memoryCitations, []);
  assert.equal((await sourceOf(v, actual.id)).lookup.route, 'retired');
  assert.equal((await ask(v, 'What helped my headache last time?')).lookup.source, null);
  assert.equal(v.calls('search').length, calls);
});
test('a check-in needs an actual matching observation and date and never implies an outcome', async (t) => {
  const [v] = await indexAccount(t);
  const { log } = await v.log({ symptoms: ['cramps'], pain_level: 4 });
  await v.wait(log.id);
  const observation = await ask(v, 'When did I last log cramps?');
  assert.equal(observation.lookup.source.id, log.id);
  assert.equal(observation.lookup.basis, 'observation');
  assert.equal(observation.lookup.source.date, log.log_date);
  const date = new Date(log.log_date + 'T12:00Z').toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    day: 'numeric',
    timeZone: 'UTC',
  });
  assert.equal((await ask(v, 'When did I log cramps on ' + date + '?')).lookup.source.id, log.id);
  assert.equal((await ask(v, 'When did I log cramps on 1990-12-01?')).lookup.source, null);
  assert.equal((await ask(v)).lookup.source, null);
});
test('older indexed and offline observations stay in History across explicit tracking choices', async (t) => {
  const [v] = await indexAccount(t);
  const phone = v.a.client('ios');
  const question = 'When did I last log cramps?';
  const { log } = await v.log({ symptoms: ['cramps'], pain_level: 4 });
  await v.wait(log.id);
  const before = await ask(v, question);
  assert.equal(before.lookup.source.id, log.id);
  const choose = async (tracking_preference) => {
    const change = await phone.send('profile', { method: 'PATCH', body: { tracking_preference } });
    assert.equal(change.status, 200);
  };
  await choose('wellbeing');
  await choose('cycle');
  const late = await phone.captured('logs', { occurredAt: log.created_at, symptoms: ['cramps'] });
  assert.equal(late.status, 200);
  await v.wait(late.body.log.id);
  const earlierAnswer = await phone.captured('logs', {
    occurredAt: log.created_at,
    symptoms: ['cramps'],
    pain_level: 6,
    pregnancy_context: 'uncertain',
  });
  assert.equal(earlierAnswer.status, 200);
  await v.wait(earlierAnswer.body.log.id);
  const current = await ask(v, question);
  assert.equal(current.lookup.route, 'memory');
  assert.equal(current.lookup.source, null);
  assert.deepEqual(current.memoryCitations, []);
  const state = (await phone.send('state')).body;
  assert.equal(state.conversations.find((c) => c.id === before.id).lookup, null);
  assert.equal(state.cycleEnabled, true);
  assert.equal(state.currentOrRecentPregnancy, true);
  assert.equal(
    state.reminders.some((r) => r.kind === 'relief_checkin'),
    false,
  );
  assert.equal((await phone.send('history/log/' + earlierAnswer.body.log.id)).status, 200);
  assert.deepEqual((await phone.send('patterns')).body.items, []);
  for (const id of [log.id, late.body.log.id])
    assert.equal((await phone.send('history/log/' + id)).status, 200);
  await v.permit(false);
  const local = await ask(v, question);
  assert.equal(local.lookup.route, 'history');
  assert.equal(local.lookup.source, null);
  const visible = await phone.captured('logs', { symptoms: ['cramps'] });
  assert.equal(visible.status, 200);
  assert.equal((await ask(v, question)).lookup.source.id, visible.body.log.id);
});

test('visible copies prevent a cleanup receipt from claiming success', async (t) => {
  const [v] = await indexAccount(t);
  const { id } = await v.outcome({ notes: 'For cramps' });
  const { revision } = await v.wait(id);
  v.plan({ keep: true });
  const receipt = await remove(v, id, revision);
  assert.equal(receipt.memory, 'blocked');
  assert.equal(v.copy(id).removed_at, null);
  assert.equal((await ask(v)).lookup.source, null);
  assert.ok(v.records().some((r) => r.id === v.copy(id).remote_id));
  v.plan();
  const proof = await v.s.elevated(v.a, v.a.web, 'retry', receipt.id, {
    type: 'retry',
    cleanup: true,
  });
  const retry = await v.a.web.send('removals/' + receipt.id + '/retry', {
    headers: proof.headers,
    body: { confirm: true, cleanup: true },
  });
  assert.equal(retry.status, 200, retry.body.error);
  assert.equal(retry.body.memory, 'verified-removed');
  assert.ok(v.copy(id).removed_at);
});

test('entry removal waits for a write to finish and verifies that no late provider copy remains', async (t) => {
  const [v] = await indexAccount(t);
  v.plan({}, { [v.route + '/upsert']: { hold: true } });
  const target = await v.outcome();
  await untilValue(() => v.calls('upsert').length);
  const operation = remove(v, target.id, target.body.receipt.revision);
  try {
    await untilValue(() => v.db.prepare("SELECT 1 FROM removals WHERE memory='processing'").get());
    assert.equal(v.calls('delete').length, 0);
    assert.equal((await v.a.web.send('history/care/' + target.id)).status, 404);
  } finally {
    v.proceed();
  }
  assert.equal((await operation).memory, 'verified-removed');
  assert.equal(v.records().length, 0);
  assert.ok(v.copy(target.id).removed_at);
  assert.equal(v.inspect(target.id), undefined);
  assert.equal(
    v.db.prepare('SELECT 1 FROM memory_sources WHERE source_id=?').get(target.id),
    undefined,
  );
});

test('old consent or a changed memory destination never authorizes recall or misdirected cleanup', async (t) => {
  const [v] = await indexAccount(t);
  const { id } = await v.outcome({ notes: 'Cramps' });
  const { revision } = await v.wait(id);
  const original = await ask(v);
  assert.equal(original.lookup.source.id, id);
  await v.permit(false);
  await v.permit();
  const fresh = await ask(v);
  assert.equal(fresh.lookup.source, null);
  await v.wait(fresh.id);
  // The service can claim its next job as soon as the completed job is visible to readers.
  const changeRoute = v.db.prepare('UPDATE memory_copies SET routing=? WHERE source_id=?');
  const resultOfChange = await untilValue(() => {
    try {
      return changeRoute.run('changed', id);
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 5) return false;
      throw error;
    }
  });
  assert.equal(resultOfChange.changes, 1);
  const result = await remove(v, id, revision);
  assert.equal(result.active, 'removed');
  assert.equal(result.memory, 'blocked');
  assert.equal(v.calls('delete').length, 0);
  assert.equal(v.copy(id).removed_at, null);
});

test('uncertain symptoms, wrong dates and a changed grant during retrieval cannot select the original entry', async (t) => {
  const [v] = await indexAccount(t);
  const { id } = await v.outcome({ notes: 'Cramps' });
  await v.wait(id);
  for (const text of [
    'What helped my knee pain last time?',
    'What worked for cramps yesterday?',
    'What worked for cramps last month?',
  ]) {
    const result = await ask(v, text);
    assert.equal(result.lookup.source, null);
    assert.deepEqual(result.memoryCitations, []);
  }
  v.plan({}, { [v.route + '/search']: { hold: true } });
  const request = v.a.web.send('companion/chat', {
    body: { text: 'What helped my cramps last time?' },
  });
  try {
    await untilValue(() => v.calls('search').length === 4);
    await v.permit(false);
  } finally {
    v.proceed();
  }
  const result = await request;
  assert.equal(result.status, 409, result.body.error);
  assert.equal(
    (await v.state()).conversations.some((c) => c.lookup?.source?.id === id),
    false,
  );
});

test('an unavailable connection is distinguished from an explicit decision to turn memory off', async (t) => {
  const [v] = await indexAccount(t);
  const { id } = await v.outcome({ notes: 'For cramps' });
  await v.wait(id);
  v.p.write([]);
  const blocked = await v.a.web.send('companion/chat', {
    body: { text: 'What helped my cramps last time?' },
  });
  assert.equal(blocked.status, 409);
  const local = await ask(v);
  assert.equal(local.lookup.route, 'unavailable');
  assert.equal(local.lookup.source.id, id);
  assert.deepEqual(local.memoryCitations, []);
  assert.equal(v.calls('search').length, 0);
});

test('a single removed observation retires history, next brief, scheduled check-in, recall and indexed copy across devices', async (t) => {
  const [v] = await indexAccount(t);
  const { sources, post, pick } = await planner(t, v);
  const note = randomUUID();
  const { log, receipt } = await v.log({ symptoms: ['cramps'], pain_level: 6, free_text: note });
  await v.wait(log.id);
  const before = await v.state();
  const alert = before.reminderSchedule.items.find((item) => item.kind === 'relief_checkin');
  assert.ok(alert);
  const original = await sources();
  assert.equal(original.items.length, 1);
  const selection = await pick(null, [original.items[0].ref]);
  const preview = await post(selection);
  assert.equal(preview.status, 200);
  const keep = await post(selection, preview.body.previewId);
  assert.equal(keep.status, 200);
  assert.ok(keep.body.pdfBase64);
  const earlier = await ask(v, 'When did I last log cramps?');
  assert.equal(earlier.lookup.source.id, log.id);
  const remote = v.copy(log.id).remote_id;
  const mobile = v.a.client('ios');
  const approval = await v.s.elevated(v.a, mobile, 'remove', randomUUID(), {
    type: 'entry',
    id: log.id,
    revision: receipt.revision,
    cleanup: true,
  });
  const response = await mobile.send('history/log/' + log.id, {
    method: 'DELETE',
    headers: { ...approval.headers, 'if-match': '"' + receipt.revision + '"' },
    body: { confirm: true, cleanup: true },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.removal.memory, 'verified-removed');
  assert.equal(response.body.removal.active, 'removed');
  const after = await v.state();
  assert.ok(!after.reminderSchedule.items.some((i) => i.id === alert.id));
  assert.ok(after.reminderSchedule.cancelledIds.includes(alert.id));
  assert.equal((await v.a.web.send('history/log/' + log.id)).status, 404);
  assert.equal((await sources()).items.filter((i) => i.ref.kind === 'log').length, 0);
  assert.equal((await post(selection)).status, 409);
  assert.equal(
    v.db.prepare('SELECT pdf FROM brief_files WHERE source_id=?').get(keep.body.record.id).pdf,
    null,
  );
  assert.equal(
    v.db
      .prepare('SELECT count(*) AS n FROM brief_selections WHERE source_id=?')
      .get(keep.body.record.id).n,
    0,
  );
  assert.equal((await ask(v, 'When did I last log cramps?')).lookup.source, null);
  assert.ok(!v.records().some((r) => r.id === remote));
  assert.equal(v.inspect(log.id), undefined);
  assert.ok(!JSON.stringify(after).includes(note));
  const personal = v.db
    .prepare(
      "SELECT name FROM main.sqlite_schema WHERE name IN ('removals','suppressed','withdrawn','retired_memory','cleanup_targets','cleanup_bindings')",
    )
    .all();
  assert.equal(personal.length, 0);
  const durable = v.db.prepare('SELECT receipt FROM rights.suppressed WHERE source=?').get(log.id);
  assert.equal(durable.receipt, response.body.removal.id);
  t.diagnostic(
    'Local record erasure ' +
      (Date.parse(response.body.removal.activeAt) - Date.parse(response.body.removal.createdAt)) +
      ' ms. Provider transport isolated.',
  );
});

test('a separate cleanup approval survives a sealed service restart and never reopens access or sends new entries', async (t) => {
  const [v] = await indexAccount(t);
  const { s, a } = v;
  const { id } = await v.outcome({ notes: 'For cramps' });
  await v.wait(id);
  const remote = v.copy(id).remote_id;
  const closure = await s.elevated(a, a.web, 'closure', randomUUID(), {
    type: 'closure',
    cleanup: false,
  });
  const result = await a.web.send('account/closure', {
    headers: closure.headers,
    body: { operationId: closure.operation, confirm: true, cleanup: false },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.active, 'removed');
  assert.equal(result.body.memory, 'awaiting-approval');
  assert.equal(result.body.service, 'waiting');
  assert.equal(v.calls('delete').length, 0);
  assert.equal(v.db.prepare('SELECT count(*) AS n FROM memory_copies').get().n, 0);
  assert.equal(v.db.prepare('SELECT count(*) AS n FROM rights.cleanup_bindings').get().n, 1);
  const writes = v.calls('upsert').length;
  await a.service.stop();
  await a.service.start();
  const retry = async (cleanup) => {
    const proof = await verifiedClient(
      s,
      'web',
      'retry',
      a.user,
      closure.operation,
      cleanup ? { type: 'retry', cleanup: true } : undefined,
    );
    return s.perform('/api/removals/' + closure.operation + '/retry', {
      client: 'web',
      headers: proof.headers,
      body: { confirm: true, cleanup },
    });
  };
  assert.equal((await retry(false)).body.memory, 'awaiting-approval');
  assert.equal(v.calls('delete').length, 0);
  assert.equal((await a.web.send('state')).status, 401);
  const missing = await qualify(s, [v.p.settings], []);
  assert.ok(missing.issues > 0);
  assert.equal((await retry(true)).body.memory, 'blocked');
  assert.equal(v.calls('delete').length, 0);
  assert.equal((await qualify(s, [v.p.settings])).issues, 0);
  const approved = await retry(true);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.memory, 'verified-removed');
  assert.equal(approved.body.service, 'pending');
  assert.equal(v.calls('delete').length, 1);
  assert.equal(v.calls('upsert').length, writes);
  assert.ok(!v.records().some((entry) => entry.id === remote));
  assert.equal(v.db.prepare('SELECT count(*) AS n FROM rights.cleanup_bindings').get().n, 0);
  assert.equal((await a.web.send('state')).status, 401);
  assert.equal((await retry(true)).body.memory, 'verified-removed');
  assert.equal(v.calls('delete').length, 1);
});
