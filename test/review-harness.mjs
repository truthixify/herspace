import assert from 'node:assert/strict';
import { boxAccount } from './box-harness.mjs';
import { renderPdf } from '../src/vault/pdf.ts';

export const choices = [
  {
    index: 0,
    action: 'amend',
    result: { name: 'Ferritin', value: 21.6, unit: 'ng/mL', flag: 'info' },
  },
  { index: 1, action: 'exclude' },
  { index: 2, action: 'confirm' },
];
export async function reviewAccount(t, x) {
  const box = await boxAccount(t, x);
  const { p, a, raw, apply, list, document, choose, sync, load } = box;
  const role = (key) => p.roles.find((r) => r.role === key);
  const memory =
    '/v1/gateway/pinecone/' +
    role('pinecone').connection +
    '/indexes/' +
    role('pinecone').index +
    '/namespaces/user:' +
    a.row.environment +
    '/documents/';
  const model = '/v1/gateway/openai/' + role('llm').connection + '/v1/chat/completions';
  raw[model] = {
    status: 200,
    body: {
      id: 'response_id',
      model: role('llm').model,
      choices: [
        {
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({ opening: 'listen', focus: 'records', activityId: null }),
          },
        },
      ],
    },
  };
  raw[memory + 'search'] = { status: 200, body: { matches: [] } };
  raw[memory + 'upsert'] = { status: 200, body: { upserted_count: 1 } };
  const bytes = await renderPdf('Review', (page) =>
    page
      .text('Collected 2026-12-02')
      .text('Ferritin 19.20 ng/mL High')
      .text('Hemoglobin 8.28 g/dL')
      .addPage()
      .text('TSH 1.29 mIU/L 0.4 - 4.0')
      .text('Confidential sentence in original'),
  );
  const name = 'private-panel.pdf';
  const input = document({ name, text: bytes });
  list('22', [input.file]);
  apply();
  await choose({ briefs: null });
  const selected = (await sync()).body.entries[0].selection;
  const result = await load(selected);
  assert.equal(result.status, 200, result.body.error);
  const { record } = result.body;
  const approve = async (key, granted = true) => {
    const row = (await p.decisions()).find((c) => c.purpose === key);
    const d = await p.decide(row, granted);
    assert.equal(d.status, 200, d.body.error);
  };
  const read = async () => (await a.web.send('vault/records?id=' + record.id)).body;
  const save = (revision, body = {}, client = a.web) =>
    client.send('vault/records/' + record.id + '/review', {
      body: { sourceVersion: 1, decisions: choices, ...body },
      headers: { 'if-match': '"' + revision + '"' },
    });
  const chat = async () => {
    const reply = await a.web.send('companion/chat', {
      body: { text: 'Can we look at my lab report?' },
    });
    assert.equal(reply.status, 200, reply.body.error);
    return reply.body;
  };
  const prompts = () =>
    p
      .requests()
      .filter((r) => r.path === model)
      .map((r) => JSON.parse(r.body.messages[1].content));
  const outgoing = () => p.requests().filter((r) => r.path.startsWith(memory) || r.path === model);
  const copies = () =>
    p
      .requests()
      .filter((r) => r.path === memory + 'upsert')
      .flatMap((r) => r.body.documents)
      .filter((r) =>
        box.db
          .prepare('SELECT 1 FROM memory_copies WHERE source_id=? AND remote_id=?')
          .get(record.id, r._id),
      );
  return {
    ...box,
    model,
    memory,
    raw,
    approve,
    record,
    save,
    read,
    name,
    bytes,
    chat,
    prompts,
    copies,
    outgoing,
  };
}
