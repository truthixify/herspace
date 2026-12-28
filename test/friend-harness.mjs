import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packet } from './speech-harness.mjs';
import { select, response } from './model-harness.mjs';
import { untilValue } from './index-harness.mjs';

export async function connectedFriend(v) {
  const { a, partner, db } = v;
  const role = (key) => partner.roles.find((r) => r.role === key);
  const llm = role('llm'),
    index = role('pinecone');
  const model = '/v1/gateway/openai/' + llm.connection + '/v1/chat/completions';
  const search =
    '/v1/gateway/pinecone/' +
    index.connection +
    '/indexes/' +
    index.index +
    '/namespaces/user:' +
    a.row.environment +
    '/documents/search';
  const file = a.service.env.HERSPACE_DB_PATH + '.test-index';
  const plan = (message, patch = {}) => {
    const recognition = v.results(message);
    recognition.body.metadata.request_id = randomUUID();
    const replies = {
      testIndex: { file, kind: 'documents' },
      [model]: { status: 200, body: response(llm, select('history', 'plan')) },
      [v.listen]: recognition,
      [v.speak]: packet,
      ...patch,
    };
    partner.write(partner.roles, replies);
    return replies;
  };
  const allow = async (purpose, value = true) => {
    const choice = (await partner.decisions()).find((c) => c.purpose === purpose);
    const result = await partner.decide(choice, value);
    assert.equal(result.status, 200, result.body.error);
  };
  await allow('memory');
  await allow('model');
  const waitFor = (id, revision) =>
    untilValue(() =>
      db
        .prepare(
          'SELECT * FROM memory_copies WHERE source_id=? AND revision=? AND confirmed_at IS NOT NULL',
        )
        .get(id, revision),
    );
  const outcome = async (activity_id = 'slow-breath', notes = 'After cramps') => {
    const b = await a.web.captured('relief/sessions', {
      action: 'start',
      activity_id,
      pain_before: 6,
    });
    assert.equal(b.status, 200, b.body.error);
    const id = b.body.session.id;
    const end = await a.web.captured('relief/sessions', {
      action: 'complete',
      id,
      revision: 1,
      pain_after: 3,
      helped: 1,
      notes,
      occurredAt: new Date().toISOString(),
    });
    assert.equal(end.status, 200, end.body.error);
    const revision = end.body.receipt.revision;
    const copy = await waitFor(id, revision);
    return { id, revision, copy };
  };
  const question = 'What helped my cramps last time? ' + randomUUID();
  plan(question);
  const phone = a.client('ios');
  const change = (id, revision, action, body, client = phone) =>
    client.send('conversations/' + id + '/' + action, {
      method: action === 'transcript' ? 'PATCH' : 'POST',
      headers: { 'if-match': '"' + revision + '"' },
      body,
    });
  const correct = (id, revision, transcript, client) =>
    change(id, revision, 'transcript', { confirm: true, transcript }, client);
  const ask = (id, revision, spoken = false, client) =>
    change(id, revision, 'reply', { confirm: true, spoken }, client);
  const state = async () => (await phone.send('state')).body;
  const turn = async (id) => (await state()).conversations.find((c) => c.id === id);
  return {
    ...v,
    phone,
    waitFor,
    plan,
    allow,
    model,
    search,
    question,
    outcome,
    change,
    correct,
    ask,
    state,
    turn,
  };
}
