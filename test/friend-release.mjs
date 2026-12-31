import assert from 'node:assert/strict';
import { exportContents } from '../src/access/exports.ts';
import { test } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { speechService, recorded, packet } from './speech-harness.mjs';
import { connectedFriend } from './friend-harness.mjs';
const setup = async (t) => connectedFriend(await speechService(t));

test('one new clip binds the released owner transcript, precise occurrence, applied choice, and spoken wording, then reconciles corrected feedback', async (t) => {
  const v = await setup(t);
  const original = await v.outcome();
  const bytes = recorded(0.35);
  const boundary = v.partner.requests().length;
  const result = await v.request(bytes);
  assert.equal(result.status, 200, result.body.error);
  const turn = result.body;
  assert.equal(turn.transcript, v.question);
  assert.equal(turn.lookup.route, 'memory');
  assert.equal(turn.lookup.source.id, original.id);
  assert.equal(turn.lookup.source.revision, original.revision);
  assert.equal(turn.assistance.kind, 'assisted');
  assert.equal(turn.assistance.selection.focus, 'history');
  assert.equal(turn.review.revision, 1);
  assert.ok(turn.review.transcribed && turn.review.synthesized);
  assert.equal(turn.audioBase64, packet.bytes);
  assert.match(turn.replyText, /6 before and 3 after/);
  const pipeline = v.partner.requests().slice(boundary, boundary + 4);
  assert.deepEqual(
    pipeline.map((r) => r.path),
    [v.listen, v.search, v.model, v.speak],
  );
  assert.equal(pipeline[0].digest, createHash('sha256').update(bytes).digest('hex'));
  const approved = JSON.parse(pipeline[2].body.messages[1].content);
  assert.equal(approved.message, v.question);
  assert.equal(approved.memories.length, 1);
  assert.match(approved.memories[0].summary, /6 before and 3 after/);
  for (const value of [original.id, original.copy.remote_id, v.a.row.environment, 'After cramps'])
    assert.equal(JSON.stringify(approved).includes(value), false);
  assert.deepEqual(pipeline[3].body, { text: turn.replyText });
  const saved = await v.turn(turn.id);
  assert.equal(saved.reply_text, turn.replyText);
  assert.deepEqual(saved.review, turn.review);
  assert.deepEqual(saved.lookup, turn.lookup);
  assert.deepEqual(saved.assistance, turn.assistance);
  assert.equal(JSON.stringify(saved).includes(packet.bytes), false);
  const change = await v.phone.send('history/care/' + original.id, {
    method: 'PATCH',
    headers: { 'if-match': '"' + original.revision + '"' },
    body: { helped: -1, pain_after: 6 },
  });
  assert.equal(change.status, 200, change.body.error);
  await v.waitFor(original.id, original.revision + 1);
  const retired = await v.turn(turn.id);
  assert.equal(retired.assistance, null);
  assert.equal(retired.review.synthesized, false);
  assert.equal(retired.review.stage, 'retired');
  assert.equal(retired.lookup.source, null);
  const next = await v.request(recorded(0.44));
  assert.equal(next.status, 200, next.body.error);
  assert.equal(next.body.lookup.basis, 'unhelpful');
  assert.equal(next.body.lookup.source.revision, original.revision + 1);
  assert.doesNotMatch(next.body.replyText, /3 after|as helpful/);
});

test('correcting speech is a versioned local action, and explicit resubmission uses only the approved text once', async (t) => {
  const v = await setup(t);
  const first = await v.outcome();
  const other = await v.outcome('quiet-room', 'For a headache');
  const { body: turn } = await v.request(recorded(0.31));
  assert.equal(turn.lookup.source.id, first.id);
  await v.waitFor(turn.id, 1);
  const before = v.partner.requests().length;
  const transcript = 'What helped with my headache before?';
  assert.equal((await v.correct(randomUUID(), 1, transcript)).status, 404);
  assert.equal((await v.correct(turn.id, 2, transcript)).status, 412);
  assert.equal((await v.change(turn.id, 1, 'transcript', { transcript })).status, 422);
  assert.equal((await v.correct(turn.id, 1, '  ')).status, 422);
  assert.equal((await v.correct(turn.id, 1, turn.transcript)).status, 422);
  const result = await v.correct(turn.id, 1, transcript);
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.cleanup, 'pending');
  assert.equal(result.body.review.revision, 2);
  assert.equal(result.body.review.stage, 'corrected');
  assert.equal(result.body.review.synthesized, false);
  const saved = await v.turn(turn.id);
  assert.equal(saved.transcript, transcript);
  assert.equal(saved.assistance, null);
  assert.equal(saved.lookup, null);
  assert.deepEqual(saved.cited_memory_ids_json, []);
  assert.equal(saved.audio_available, 0);
  assert.equal((await v.correct(turn.id, 1, 'Another text')).status, 412);
  const older = await v.phone.send('history/conversation/' + turn.id + '?version=1');
  assert.equal(older.status, 200, older.body.error);
  assert.equal(older.body.value.transcript, v.question);
  assert.doesNotMatch(older.body.value.reply_text, /6 before/);
  assert.equal(
    v.db.prepare('SELECT 1 FROM memory_sources WHERE source_id=?').get(turn.id),
    undefined,
  );
  assert.equal(v.partner.requests().length, before);
  assert.equal((await v.ask(turn.id, 1)).status, 412);
  assert.equal(
    (await v.change(turn.id, 2, 'reply', { confirm: true, text: 'Changed' })).status,
    422,
  );
  const attempts = await Promise.all([v.ask(turn.id, 2, true), v.ask(turn.id, 2, true, v.a.web)]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
  const answer = attempts.find((r) => r.status === 200).body;
  assert.equal(answer.transcript, transcript);
  assert.equal(answer.id, turn.id);
  assert.equal(answer.review.stage, 'answered');
  assert.equal(answer.review.revision, 2);
  assert.equal(answer.lookup.source.id, other.id);
  assert.equal(answer.listenRequestId, undefined);
  assert.equal((await v.ask(turn.id, 2)).status, 409);
  assert.equal(v.calls().length, 1);
  assert.equal(v.posts().length, 2);
  assert.equal(v.turns().length, 1);
  assert.equal(v.turns()[0].input_mode, 'voice');
  assert.equal(
    JSON.parse(
      v.partner
        .requests()
        .filter((r) => r.path === v.model)
        .at(-1).body.messages[1].content,
    ).message,
    transcript,
  );
  assert.equal((await v.turn(turn.id)).reply_text, answer.replyText);
});

test('an urgent correction stops all routine processing and a later edit cannot suppress the earlier action', async (t) => {
  const v = await setup(t);
  const { body } = await v.request(recorded(0.19));
  await v.waitFor(body.id, 1);
  const count = v.partner.requests().length;
  const alert = await v.correct(body.id, 1, 'I have sudden severe abdominal pain');
  assert.equal(alert.status, 200, alert.body.error);
  assert.equal(alert.body.safety.level, 'urgent');
  assert.equal(alert.body.review.stage, 'warning');
  assert.match(alert.body.replyText, /emergency/i);
  const prior = (await v.state()).safetyNotice;
  assert.ok(prior);
  const later = await v.correct(body.id, 2, 'I wanted to make a note.');
  assert.equal(later.status, 200, later.body.error);
  assert.equal(later.body.safety.level, 'urgent');
  assert.equal(later.body.previousWarning, true);
  assert.equal(later.body.replyText, alert.body.replyText);
  assert.deepEqual((await v.state()).safetyNotice, prior);
  assert.equal((await v.ask(body.id, 3, true)).status, 409);
  assert.equal(
    (await v.change(body.id, 3, 'review', { confirm: true, decision: 'unsupported' })).status,
    409,
  );
  const read = await v.phone.send('safety/read', { body: { id: prior.id } });
  assert.equal(read.status, 200);
  assert.equal((await v.ask(body.id, 3, true)).status, 409);
  assert.equal(v.partner.requests().length, count);
});

test('feedback removes the unsupported answer and records no new provider evidence, including across restart', async (t) => {
  const v = await setup(t);
  await v.outcome();
  const { body } = await v.request(recorded(0.54));
  await v.waitFor(body.id, 1);
  const count = v.partner.requests().length;
  const feedback = { confirm: true, decision: 'unsupported' };
  const result = await v.change(body.id, 1, 'review', feedback);
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.review.stage, 'unsupported');
  assert.equal((await v.change(body.id, 1, 'review', feedback)).status, 412);
  await v.a.service.stop();
  await v.a.service.start();
  const fresh = await v.turn(body.id);
  assert.equal(fresh.review.stage, 'unsupported');
  assert.equal(fresh.review.revision, 2);
  assert.equal(fresh.assistance, null);
  assert.equal(fresh.lookup, null);
  assert.equal(fresh.audio_available, 0);
  assert.match(fresh.reply_text, /marked this reply unsupported/);
  assert.equal(v.partner.requests().length, count);
  assert.equal((await v.ask(body.id, 2)).status, 409);
});

test('a later text revision invalidates in-flight selection before speech or persistence', async (t) => {
  const v = await setup(t);
  const { body } = await v.request(recorded(0.26));
  await v.waitFor(body.id, 1);
  const result = await v.correct(body.id, 1, 'What helped my headache before?');
  assert.equal(result.status, 200);
  const responses = v.plan(v.question);
  v.plan(v.question, { [v.model]: { ...responses[v.model], hold: true } });
  const send = v.ask(body.id, 2, true, v.a.web);
  try {
    await v.wait(v.model, 1);
    const changed = await v.correct(body.id, 2, 'What helped my cramps before?');
    assert.equal(changed.status, 200);
  } finally {
    v.proceed();
  }
  const interrupted = await send;
  assert.equal(interrupted.status, 409, interrupted.body.error);
  const stored = await v.turn(body.id);
  assert.equal(stored.review.revision, 3);
  assert.equal(stored.review.stage, 'corrected');
  assert.equal(stored.assistance, null);
  assert.equal(stored.transcript, 'What helped my cramps before?');
  assert.equal(v.posts().length, 1);
  assert.equal(v.calls().length, 1);
});

test('a corrected voice question cannot be moved through a different episode, including after recovery', async (t) => {
  const v = await setup(t);
  const { body } = await v.request(recorded(0.18));
  await v.waitFor(body.id, 1);
  const edited = await v.correct(body.id, 1, 'When is my next period?');
  assert.equal(edited.status, 200);
  const revision = edited.body.review.revision;
  const episode = await v.phone.captured('pregnancies', {});
  assert.equal(episode.status, 200);
  assert.equal((await v.ask(body.id, revision)).status, 409);
  const end = await v.phone.send('pregnancies/' + episode.body.episodeId, {
    method: 'PATCH',
    headers: { 'If-Match': '"1"' },
    body: { action: 'end', support: 'recovery' },
  });
  assert.equal(end.status, 200);
  assert.equal((await v.ask(body.id, revision)).status, 409);
  const saved = await v.phone.send('history/conversation/' + body.id);
  assert.equal(saved.body.review.stage, 'corrected');
  assert.equal(saved.body.value.transcript, 'When is my next period?');
  assert.equal(saved.body.value.audio_available, 0);
});

test('all optional permissions can be withdrawn before correcting and submitting without resending audio', async (t) => {
  const v = await setup(t);
  await v.outcome();
  const { body } = await v.request(recorded(0.18));
  await v.waitFor(body.id, 1);
  await v.allow('voice', false);
  await v.allow('model', false);
  await v.allow('memory', false);
  const calls = v.partner.requests().length;
  const edited = await v.correct(body.id, 1, 'What helped my cramps?');
  assert.equal(edited.status, 200);
  const r = await v.ask(body.id, 2, true);
  assert.equal(r.status, 200, r.body.error);
  assert.equal(r.body.assistance.kind, 'off');
  assert.equal(r.body.lookup.route, 'history');
  assert.equal(r.body.audioBase64, null);
  assert.equal(v.partner.requests().length, calls);
  const written = await v.a.web.send('companion/chat', { body: { text: 'Write something down.' } });
  assert.equal((await v.correct(written.body.id, 1, 'Changed')).status, 422);
});

test('an interrupted approved correction waits for a new deliberate request after a personal service restart', async (t) => {
  const v = await setup(t);
  const { body } = await v.request(recorded(0.26));
  await v.waitFor(body.id, 1);
  const result = await v.correct(body.id, 1, 'What helped my cramps before?');
  assert.equal(result.status, 200);
  const responses = v.plan(v.question);
  v.plan(v.question, { [v.model]: { ...responses[v.model], hold: true } });
  const first = v.ask(body.id, 2, true);
  await v.wait(v.model, 1);
  assert.equal((await v.turn(body.id)).review.stage, 'sending');
  await v.a.service.crash();
  assert.notEqual((await first).status, 200);
  v.plan(v.question);
  await v.a.service.start();
  const stored = await v.turn(body.id);
  assert.equal(stored.review.stage, 'interrupted');
  assert.equal(stored.assistance, null);
  assert.equal(stored.audio_available, 0);
  assert.equal(v.partner.requests().filter((r) => r.path === v.model).length, 2);
  assert.equal((await v.ask(body.id, 2)).status, 200);
  assert.equal((await v.turn(body.id)).review.stage, 'answered');
  assert.equal(v.partner.requests().filter((r) => r.path === v.model).length, 3);
  assert.equal(v.calls().length, 1);
  assert.equal(v.posts().length, 1);
});

test('an urgent edit on a stale version still returns guidance without changing the current message', async (t) => {
  const v = await setup(t);
  const { body } = await v.request(recorded(0.26));
  await v.waitFor(body.id, 1);
  assert.equal((await v.correct(body.id, 1, 'What did I record?')).status, 200);
  const before = v.partner.requests().length;
  const changed = await v.correct(body.id, 1, 'I am fainting and have chest pain');
  assert.equal(changed.status, 412);
  assert.ok(changed.body.urgentAction);
  assert.equal((await v.turn(body.id)).transcript, 'What did I record?');
  assert.equal(v.partner.requests().length, before);
});

test('exports explain the saved transcript, prior text, choice and source without provider references, and deletion removes all four', async (t) => {
  const v = await setup(t);
  const target = await v.outcome();
  const { body } = await v.request(recorded(0.51));
  await v.waitFor(body.id, 1);
  const message = 'What helped with cramps last time? ' + randomUUID();
  assert.equal((await v.correct(body.id, 1, message)).status, 200);
  const result = await v.ask(body.id, 2, true);
  assert.equal(result.status, 200, result.body.error);
  await v.waitFor(body.id, 2);
  const text = () => exportContents(v.db, 'json', new Date()).toString();
  const data = JSON.parse(text());
  assert.equal(data.conversations[0].transcript, message);
  assert.equal(data.conversation_reviews[0].revision, 2);
  assert.equal(data.conversation_reviews[0].synthesized, true);
  assert.equal(data.conversation_choices[0].outcome.kind, 'assisted');
  assert.equal(data.conversation_evidence[0].source_id, target.id);
  const previous = await v.a.web.send('history/conversation/' + body.id + '?version=1');
  assert.equal(previous.body.review, null);
  assert.ok(text().includes(v.question));
  for (const key of [
    'response_digest',
    'listen_digest',
    'speech_digest',
    body.listenRequestId,
    body.speakRequestId,
    packet.bytes,
  ])
    if (key) assert.equal(text().includes(key), false);
  const proof = await v.s.elevated(v.a, v.phone, 'remove', randomUUID(), {
    type: 'entry',
    id: body.id,
    revision: 2,
    cleanup: true,
  });
  const deletion = await v.phone.send('history/conversation/' + body.id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"2"' },
    body: { confirm: true, cleanup: true },
  });
  assert.equal(deletion.status, 200, deletion.body.error);
  assert.equal(deletion.body.removal.memory, 'verified-removed');
  assert.equal((await v.a.web.send('history/conversation/' + body.id + '?version=1')).status, 404);
  const after = JSON.parse(text());
  for (const field of [
    'conversations',
    'conversation_reviews',
    'conversation_choices',
    'conversation_evidence',
  ])
    assert.deepEqual(after[field], []);
  assert.equal(text().includes(message) || text().includes(v.question), false);
});
