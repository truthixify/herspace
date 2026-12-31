import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { indexAccount, untilValue } from './index-harness.mjs';

for (const kind of ['documents', 'vectors']) {
  test(
    'confirmed ' +
      kind +
      ' are isolated even when two owners have the same care ID and the same profile name',
    async (t) => {
      const accounts = await indexAccount(t, kind, 2);
      const same = randomUUID();
      for (const [i, v] of accounts.entries()) {
        const { id, body, submit } = await v.outcome({
          after: 2 + i,
          same,
          notes: 'Keep ' + randomUUID() + ' off the wire.',
        });
        assert.equal(id, same);
        assert.equal(body.session.profile_id, 'owner');
        assert.equal(body.memoryStatus, 'pending');
        assert.equal(body.memorySynced, false);
        const job = await v.wait(id);
        assert.equal(job.evidence, 'confirmed');
        const copy = v.copy(id);
        assert.notEqual(copy.remote_id, id);
        assert.equal(copy.revision, body.receipt.revision);
        assert.equal(copy.operation_id, job.operation_id);
        assert.ok(copy.sent_at && copy.accepted_at && copy.confirmed_at);
        assert.equal(copy.retrieved_at, null);
        assert.equal(copy.removed_at, null);
        assert.equal(
          v.db
            .prepare('SELECT COUNT(*) n FROM memory_sources WHERE source_id=? AND revision=?')
            .get(same, copy.revision).n,
          1,
        );
        const [remote] = v.records().filter((r) => r.namespace === v.namespace);
        assert.equal(remote.id, copy.remote_id);
        assert.equal(remote.fields.kind, 'relief_outcome');
        assert.equal(remote.fields.proof, copy.proof);
        assert.equal(remote.fields.purpose, 'memory');
        assert.equal(remote.fields.representation, 1);
        assert.equal(remote.fields.revision, body.receipt.revision);
        assert.equal(remote.fields.pain_after, 2 + i);
        assert.equal(remote.fields.pain_before, 7);
        assert.equal(remote.fields.helped, 1);
        assert.equal(remote.fields.activity, 'slow-breath');
        assert.equal(remote.fields.recordedDate, copy.recorded_date);
        assert.equal(JSON.stringify(v.p.requests()).includes(body.session.notes), false);
        assert.equal(JSON.stringify(v.p.requests()).includes(same), false);
        const [sent] = v.calls('upsert'),
          [read] = v.calls('fetch');
        assert.equal(sent.path, v.route + '/upsert');
        assert.equal(read.path, v.route + '/fetch');
        assert.equal(
          sent.headers['x-pinecone-api-version'],
          kind === 'documents' ? '2026-10' : '2025-10',
        );
        assert.equal(
          read.headers['x-pinecone-api-version'],
          sent.headers['x-pinecone-api-version'],
        );
        if (kind === 'vectors') {
          assert.equal(v.calls('embed').length, 1);
          assert.equal(sent.body.namespace, v.namespace);
          assert.equal(sent.body.vectors[0].values.length, 1024);
          assert.equal(new URLSearchParams(read.query).get('namespace'), v.namespace);
          assert.equal(new URLSearchParams(read.query).get('ids'), copy.remote_id);
        } else {
          assert.deepEqual(read.body.ids, [copy.remote_id]);
          assert.ok(read.body.include_fields.includes('proof'));
        }
        const replay = await submit();
        assert.equal(replay.body.receipt.replayed, true);
        assert.equal(replay.body.memorySynced, true);
        assert.equal(v.calls('upsert').length, 1);
        assert.equal(v.calls('fetch').length, 1);
        const receipt = await v.a.web.send('operations/' + job.operation_id);
        assert.equal(receipt.status, 200, receipt.body.error);
        assert.equal(receipt.body.operation.affectedRecord, same);
        assert.equal(receipt.body.operation.acceptedAt, copy.accepted_at);
        assert.equal(receipt.body.operation.confirmedAt, copy.confirmed_at);
        assert.equal(receipt.body.operation.retrievedAt, null);
        assert.equal(
          (await accounts[1 - i].a.web.send('operations/' + job.operation_id)).status,
          404,
        );
      }
      assert.notEqual(accounts[0].namespace, accounts[1].namespace);
      assert.notEqual(accounts[0].copy(same).remote_id, accounts[1].copy(same).remote_id);
      assert.equal(accounts[0].records().length, 2);
    },
  );
}
test('an accepted vector with a rejected fetch can be verified by exact ID and proof without repeating the write', async (t) => {
  const [v] = await indexAccount(t, 'vectors');
  v.plan({ fetchFailure: 400 });
  const { id } = await v.outcome();
  const job = await untilValue(() => {
    const current = v.inspect(id);
    return current && !['pending', 'sending'].includes(current.status) && current;
  });
  assert.equal(job.status, 'complete');
  assert.equal(job.evidence, 'confirmed');
  const copy = v.copy(id);
  assert.ok(copy.accepted_at && copy.confirmed_at);
  assert.equal(copy.retrieved_at, null);
  assert.equal(v.calls('upsert').length, 1);
  assert.equal(v.calls('embed').length, 1);
  assert.equal(v.calls('fetch').length, 1);
  const queries = v.calls('query');
  assert.equal(queries.length, 1);
  const [request] = queries;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, v.origin + '/query');
  assert.equal(request.headers['x-pinecone-api-version'], '2025-10');
  assert.deepEqual(request.body, {
    namespace: v.namespace,
    id: copy.remote_id,
    filter: { proof: { $eq: copy.proof } },
    topK: 1,
    includeMetadata: true,
    includeValues: false,
  });
});

test('an exact ID check cannot replace a missing acknowledgement, ignore a refusal or accept a stale revision', async (t) => {
  const [v] = await indexAccount(t, 'vectors');
  for (const plan of [
    { mismatch: true },
    { patch: { proof: randomUUID() } },
    { patch: { revision: 99 } },
    { patch: { helped: 0 } },
    { hidden: true },
  ]) {
    v.plan({ fetchFailure: 400, ...plan });
    const { id } = await v.outcome();
    const job = await v.wait(id, 'uncertain');
    assert.equal(job.evidence, 'accepted');
    assert.equal(v.copy(id).confirmed_at, null);
    assert.equal(v.copy(id).retrieved_at, null);
  }
  assert.equal(v.calls('query').length, 5);
  for (const status of [401, 403, 405]) {
    v.plan({ fetchFailure: status });
    const { id } = await v.outcome();
    await v.wait(id, 'failed');
    assert.equal(v.copy(id).confirmed_at, null);
  }
  v.plan({ lost: true, fetchFailure: 400 });
  const lost = await v.outcome();
  await v.wait(lost.id, 'uncertain');
  await v.due(lost.id);
  await v.wait(lost.id, 'failed');
  const copy = v.copy(lost.id);
  assert.equal(copy.accepted_at, null);
  assert.equal(copy.confirmed_at, null);
  assert.equal(v.calls('query').length, 5);
});

test('a new memory grant cannot resume a rejected read for the previous grant', async (t) => {
  const [v] = await indexAccount(t, 'vectors');
  v.plan({ fetchFailure: 400 }, { [v.route + '/fetch']: { hold: true } });
  const first = await v.outcome();
  try {
    await untilValue(() => v.calls('fetch').length === 1);
    assert.ok(v.copy(first.id).accepted_at);
    await v.permit(false);
    await v.permit();
    assert.equal(v.inspect(first.id).status, 'cancelled');
  } finally {
    v.proceed();
  }
  v.plan({ fetchFailure: 400 });
  const second = await v.outcome();
  await v.wait(second.id);
  assert.equal(v.copy(first.id).confirmed_at, null);
  assert.equal(v.copy(first.id).retrieved_at, null);
  assert.deepEqual(
    v.calls('query').map((r) => r.body.id),
    [v.copy(second.id).remote_id],
  );
});

test('local record, idempotency receipt and other work remain available while the first remote write is held', async (t) => {
  const [v] = await indexAccount(t);
  v.plan({}, { [v.route + '/upsert']: { hold: true } });
  try {
    const first = await v.outcome();
    await untilValue(() => v.calls('upsert').length === 1);
    assert.equal((await first.submit()).body.memoryStatus, 'sending');
    assert.equal(v.inspect(first.id).status, 'sending');
    assert.equal(
      v.db.prepare('SELECT helped FROM relief_sessions WHERE id=?').get(first.id).helped,
      1,
    );
    assert.equal((await v.state()).recentSessions[0].id, first.id);
    const second = await v.log({
      symptoms: ['cramps'],
      free_text: 'Do not send this address test@example.invalid.',
    });
    assert.equal(second.memoryStatus, 'pending');
    assert.equal(v.inspect(second.log.id).status, 'pending');
    await v.permit(false);
    await v.permit(true);
    assert.equal(v.inspect(first.id).status, 'cancelled');
    assert.equal(v.inspect(second.log.id).status, 'cancelled');
    v.proceed();
    await untilValue(() => v.records().length === 1);
    const third = await v.log({
      symptoms: ['headache'],
      free_text: 'Do not send this address test@example.invalid.',
    });
    await v.wait(third.log.id);
    assert.equal(v.calls('upsert').length, 2);
    assert.equal(v.db.prepare('SELECT count(*) n FROM memory_sources').get().n, 1);
    assert.equal(v.copy(second.log.id), undefined);
    assert.equal(v.copy(first.id).confirmed_at, null);
    assert.doesNotMatch(JSON.stringify(v.p.requests()), /example.invalid|address|cramps/);
    assert.equal(v.copy(third.log.id).confirmed_at !== null, true);
    assert.notEqual(v.inspect(third.log.id).grant_id, v.inspect(second.log.id).grant_id);
  } finally {
    v.proceed();
  }
});
test('a dropped acknowledgment reconciles by reading the exact derivative after restart without repeating the upload', async (t) => {
  const [v] = await indexAccount(t);
  v.plan({ lost: true });
  const { id } = await v.outcome();
  const first = await v.wait(id, 'uncertain');
  assert.equal(first.evidence, 'unknown');
  assert.equal(v.copy(id).accepted_at, null);
  assert.equal(v.records().length, 1);
  assert.equal(v.calls('fetch').length, 0);
  await v.a.service.stop();
  v.plan();
  await v.a.service.start();
  await v.due(id);
  const result = await v.wait(id);
  assert.equal(result.operation_id, first.operation_id);
  assert.equal(result.support_reference, first.support_reference);
  assert.equal(result.evidence, 'confirmed');
  assert.equal(v.copy(id).accepted_at, null);
  assert.ok(v.copy(id).confirmed_at);
  assert.equal(v.calls('upsert').length, 1);
  assert.equal(v.calls('fetch').length, 1);
});
test('eventual visibility, incorrect namespaces, mismatched contents and a failed fetch never masquerade as confirmation', async (t) => {
  const [v] = await indexAccount(t);
  for (const plan of [
    { hidden: true },
    { mismatch: true },
    { patch: { revision: 99 } },
    { patch: { text: 'Changed' } },
    { patch: { proof: randomUUID() } },
    { fetchFailure: 503 },
  ]) {
    v.plan(plan);
    const { id } = await v.outcome();
    const job = await v.wait(id, 'uncertain');
    assert.equal(job.evidence, 'accepted');
    assert.ok(v.copy(id).accepted_at);
    assert.equal(v.copy(id).confirmed_at, null);
    assert.equal(v.db.prepare('SELECT * FROM memory_sources WHERE source_id=?').get(id), undefined);
    v.plan();
    await v.due(id);
    const confirmed = await v.wait(id);
    assert.equal(confirmed.operation_id, job.operation_id);
    assert.equal(confirmed.attempts, 2);
  }
  assert.equal(v.calls('upsert').length, 6);
  assert.equal(v.calls('fetch').length, 12);
  const activity = v.db
    .prepare(
      "SELECT sum(attempts) attempts,sum(retries) retries FROM rights.service_meters WHERE service='provider-job'",
    )
    .get();
  assert.equal(activity.attempts, 12);
  assert.equal(activity.retries, 6);
});
test('a wrong upsert count is uncertain and a refused write leaves local history intact', async (t) => {
  const [v] = await indexAccount(t);
  v.plan({ count: 0 });
  const first = await v.outcome();
  await v.wait(first.id, 'uncertain');
  assert.equal(v.copy(first.id).accepted_at, null);
  assert.equal(v.copy(first.id).confirmed_at, null);
  v.plan({ refused: 403 });
  const second = await v.outcome();
  assert.equal((await v.wait(second.id, 'failed')).evidence, 'refused');
  assert.equal(v.calls('fetch').length, 0);
  assert.equal(
    v.db.prepare('SELECT COUNT(*) n FROM relief_sessions WHERE completed_at IS NOT NULL').get().n,
    2,
  );
  assert.equal(v.db.prepare('SELECT COUNT(*) n FROM memory_sources').get().n, 0);
});

test('a crash in the verification read keeps the acknowledgment and permits a read only after the lease expires', async (t) => {
  const [v] = await indexAccount(t);
  v.plan({}, { [v.route + '/fetch']: { hold: true } });
  const { id } = await v.outcome();
  await untilValue(() => v.calls('fetch').length === 1);
  const initial = v.inspect(id);
  assert.equal(initial.status, 'sending');
  assert.equal(initial.evidence, 'accepted');
  await v.a.service.crash();
  v.plan();
  await v.a.service.start();
  await v.state();
  assert.equal(v.calls('fetch').length, 1);
  assert.equal(v.inspect(id).lease_until, initial.lease_until);
  await v.due(id);
  await v.wait(id);
  assert.equal(v.inspect(id).operation_id, initial.operation_id);
  assert.equal(v.calls('upsert').length, 1);
  assert.equal(v.calls('fetch').length, 2);
  assert.ok(v.copy(id).confirmed_at);
});
test('a changed document revision cannot reuse the earlier provider copy', async (t) => {
  const [v] = await indexAccount(t);
  const first = await v.log({ symptoms: ['cramps'], pain_level: 4 });
  const id = first.log.id;
  await v.wait(id);
  const original = v.copy(id);
  const result = await v.a.web.send('history/log/' + id, {
    method: 'PATCH',
    headers: { 'if-match': '"1"' },
    body: { pain_level: 5 },
  });
  assert.equal(result.status, 200, result.body.error);
  const current = await v.wait(id);
  assert.equal(current.revision, 2);
  const second = v.copy(id);
  assert.notEqual(original.remote_id, second.remote_id);
  assert.notEqual(original.proof, second.proof);
  assert.equal(v.calls('upsert').length, 2);
  assert.equal(v.records().find((item) => item.id === second.remote_id).fields.revision, 2);
  assert.equal(
    v.db.prepare('SELECT revision FROM memory_sources WHERE source_id=?').get(id).revision,
    2,
  );
});
test('an unsupported embedding or mid-embedding withdrawal never reaches vector storage', async (t) => {
  const [v] = await indexAccount(t, 'vectors');
  v.plan({ dimension: 128 });
  const first = await v.outcome();
  await v.wait(first.id, 'failed');
  assert.equal(v.calls('upsert').length, 0);
  assert.equal(v.copy(first.id).sent_at, null);
  const path = v.calls('embed')[0].path;
  v.plan({}, { [path]: { hold: true } });
  const second = await v.outcome();
  try {
    await untilValue(() => v.calls('embed').length === 2);
    await v.permit(false);
    await v.permit();
    assert.equal(v.inspect(second.id).status, 'cancelled');
  } finally {
    v.proceed();
  }
  v.plan();
  const next = await v.outcome();
  await v.wait(next.id);
  assert.equal(v.calls('upsert').length, 1);
  assert.equal(v.records()[0].id, v.copy(next.id).remote_id);
});
