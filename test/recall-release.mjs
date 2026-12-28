import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { indexAccount, untilValue } from './index-harness.mjs';

async function ask(v, text = 'What helped my cramps last time?', client = v.a.web) {
  const response = await client.send('companion/chat', { body: { text } });
  assert.equal(response.status, 200, response.body.error);
  return response.body;
}
const sourceOf = async (v, id) => (await v.state()).conversations.find((c) => c.id === id);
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
  v.db.prepare('UPDATE memory_copies SET routing=? WHERE source_id=?').run('changed', id);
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
