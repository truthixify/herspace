import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { recorded, packet, speechService } from './speech-harness.mjs';

test('recognition keeps each submitted byte sequence, request receipts and final speech wording separate', async (t) => {
  const v = await speechService(t);
  for (const [idx, transcript] of ['How do I add a note?', 'Can I see my calendar?'].entries()) {
    const response = v.results(transcript);
    const listenRequestId = randomUUID();
    response.body.metadata.request_id = listenRequestId;
    const speakRequestId = randomUUID();
    v.apply(response, {
      ...packet,
      headers: { ...packet.headers, 'dg-request-id': speakRequestId },
    });
    const clip = recorded((idx + 1) * 0.1);
    const turn = await v.request(clip);
    assert.equal(turn.status, 200, turn.body.error);
    assert.equal(turn.body.transcript, transcript);
    assert.equal(turn.body.listenRequestId, listenRequestId);
    assert.equal(turn.body.speakRequestId, speakRequestId);
    assert.equal(turn.body.audioType, 'audio/mpeg');
    assert.equal(turn.body.audioBase64, packet.bytes);
    const [input, output] = v.partner.requests().slice(idx * 2);
    assert.equal(input.digest, createHash('sha256').update(clip).digest('hex'));
    assert.equal(input.bytes, clip.length);
    assert.equal(input.headers['content-type'], 'audio/wav');
    assert.equal(input.query, '?model=nova-3&smart_format=true&punctuate=true');
    assert.equal(output.path, v.speak);
    assert.equal(output.headers.accept, 'audio/mpeg');
    assert.equal(output.query, '?model=aura-2-thalia-en');
    assert.deepEqual(output.body, { text: turn.body.replyText });
    assert.equal(v.turns()[idx].reply_text, turn.body.replyText);
    assert.equal(v.turns()[idx].transcript, transcript);
    assert.ok(!JSON.stringify(v.turns()).includes(packet.bytes));
  }
  assert.equal(v.partner.requests().length, 4);
  assert.notEqual(v.calls()[0].digest, v.calls()[1].digest);
});

test('Homegirl introduces herself briefly and speaks the same answer that is saved', async (t) => {
  const v = await speechService(t);
  const audio = recorded(0.14);
  v.apply(v.results('Hey Homegirl!'), packet);
  const turn = await v.request(audio);
  assert.equal(turn.status, 200, turn.body.error);
  assert.equal(turn.body.replyText, 'I’m Homegirl. What’s on your mind?');
  assert.deepEqual(turn.body.suggestedActivities, []);
  const calls = v.partner.requests();
  assert.deepEqual(
    calls.map((c) => c.path),
    [v.listen, v.speak],
  );
  assert.deepEqual(calls.at(-1).body, { text: turn.body.replyText });
  assert.equal(v.turns()[0].reply_text, turn.body.replyText);
});

test('unsupported, disguised, ambiguous or injected recordings are blocked before any request', async (t) => {
  const v = await speechService(t);
  for (const type of [
    'audio/aac',
    'audio/mpeg',
    'audio/ogg',
    'video/webm',
    'audio/webm',
    'audio/x-m4a',
    'audio/mp4',
    'text/plain',
  ]) {
    assert.equal((await v.request(recorded(), type)).status, 422);
  }
  assert.equal((await v.request(Buffer.from('RIFF'), 'audio/wav')).status, 422);
  for (const extras of [
    { previewTranscript: 'do not use' },
    { spoken: '1' },
    { spoken: 'yes' },
    { audio: 'second' },
  ])
    assert.equal((await v.request(recorded(), 'audio/wav', true, extras)).status, 422);
  assert.equal(v.partner.requests().length, 0);
  assert.equal(v.turns().length, 0);
});

test('silence, failed recognition and malformed replies stay unassessed with no downstream calls or durable text', async (t) => {
  const v = await speechService(t);
  const bad = v.results();
  bad.body.results.channels[0].alternatives[0].confidence = 12;
  const ambiguous = v.results();
  ambiguous.body.results.channels.push(v.results().body.results.channels[0]);
  for (const [result, status] of [
    [v.results('   '), 422],
    [bad, 502],
    [ambiguous, 502],
    [{ status: 504 }, 502],
    [{ status: 403 }, 502],
    [{ status: 200, body: {} }, 502],
    [
      {
        status: 200,
        bytes: Buffer.from([255, 254]).toString('base64'),
        headers: { 'content-type': 'application/json' },
      },
      502,
    ],
    [
      {
        status: 200,
        bytes: 'e30=',
        headers: { 'content-type': 'application/json', 'content-length': String(3 * 1024 * 1024) },
      },
      502,
    ],
  ]) {
    v.apply(result, packet);
    const response = await v.request();
    assert.equal(response.status, status);
    assert.equal(response.body.transcript, undefined);
    assert.equal(response.body.safetyLevel, undefined);
    assert.ok(!JSON.stringify(response.body).includes(v.text));
  }
  assert.equal(v.calls().length, 8);
  assert.equal(v.partner.requests().length, v.calls().length);
  assert.equal(v.turns().length, 0);
  assert.equal(v.db.prepare('SELECT count(*) n FROM provider_jobs').get().n, 0);
});

test('speech refusal, timeout, malformed MPEG, wrong type and oversize leave the entire reply readable', async (t) => {
  const v = await speechService(t);
  for (const failed of [
    { status: 504 },
    { status: 503 },
    { ...packet, headers: {} },
    { ...packet, bytes: '' },
    { ...packet, bytes: 'e30=' },
    { ...packet, headers: { 'content-type': 'audio/wav' } },
    { ...packet, headers: { ...packet.headers, 'content-length': '5300000' } },
  ]) {
    v.apply(v.results(), failed);
    const turn = await v.request();
    assert.equal(turn.status, 200);
    assert.equal(turn.body.audioBase64, null);
    assert.equal(turn.body.speakRequestId, undefined);
    assert.ok(turn.body.replyText.length);
    const row = v.turns().at(-1);
    assert.equal(row.audio_available, 0);
    assert.equal(row.reply_text, turn.body.replyText);
    assert.equal(v.posts().at(-1).body.text, row.reply_text);
    assert.equal(
      (await v.partner.decisions()).find((r) => r.purpose === 'voice').status,
      'degraded',
    );
  }
  assert.equal(v.posts().length, 7);
});

test('no synthesis for missing local playback choice, account mute, or a second device muting during recognition', async (t) => {
  const v = await speechService(t);
  v.apply(v.results(), packet);
  assert.equal((await v.request(recorded(), 'audio/wav', false)).body.audioType, null);
  assert.equal(
    (await v.a.web.send('companion/chat', { body: { text: 'Listen' } })).body.audioType,
    null,
  );
  await v.set(0);
  assert.equal((await v.request()).body.audioType, null);
  assert.equal(v.posts().length, 0);
  await v.set(1);
  const before = v.calls().length;
  v.apply({ ...v.results(), hold: true }, packet);
  const waiting = v.request();
  await v.wait(v.listen, before);
  await v.set(0);
  v.proceed();
  const result = await waiting;
  assert.equal(result.status, 200);
  assert.equal(result.body.audioType, null);
  assert.ok(result.body.replyText);
  assert.equal(v.posts().length, 0);
});
for (const reason of ['consent', 'mute']) {
  test(
    'discard speech in progress after ' + reason + ' changes, preserving the assessed reply',
    async (t) => {
      const v = await speechService(t);
      v.apply(v.results(), { ...packet, hold: true });
      const waiting = v.request();
      await v.wait(v.speak);
      if (reason === 'consent') {
        await v.permit(false);
        await v.permit(true);
      } else await v.set(0);
      const result = await waiting;
      assert.equal(result.status, 200, result.body.error);
      assert.ok(result.body.replyText);
      assert.equal(result.body.audioBase64, null);
      assert.equal(v.turns()[0].audio_available, 0);
      assert.equal(v.posts().length, 1);
    },
  );
}

test('a changed tracking plan cancels pending synthesis without saving the old turn', async (t) => {
  const v = await speechService(t);
  v.apply(v.results(), { ...packet, hold: true });
  const waiting = v.request();
  await v.wait(v.speak);
  const changed = await v.a.client('android').captured('logs', { pregnancy_context: 'uncertain' });
  assert.equal(changed.status, 200);
  const result = await waiting;
  assert.equal(result.status, 409);
  assert.equal(result.body.replyText, undefined);
  assert.equal(result.body.audioBase64, undefined);
  assert.equal(v.turns().length, 0);
  assert.equal(v.posts().length, 1);
});

test('withdrawal during recognition cancels the transfer, with no writing or follow-on calls after regrant', async (t) => {
  const v = await speechService(t);
  v.apply({ ...v.results(), hold: true }, packet);
  const waiting = v.request();
  await v.wait(v.listen);
  await v.permit(false);
  await v.permit(true);
  const response = await waiting;
  assert.equal(response.status, 502);
  assert.equal(response.body.transcript, undefined);
  assert.equal(v.turns().length, 0);
  assert.equal(v.partner.requests().length, 1);
});

test('a late transcript uses safety context added on another device without saving to the wrong timeline', async (t) => {
  const v = await speechService(t);
  v.apply({ ...v.results('I noticed spotting'), hold: true }, packet);
  const response = v.request();
  await v.wait(v.listen);
  const update = await v.a.client('android').captured('logs', {
    pregnancy_context: 'recent',
    mood: 'calm',
  });
  v.proceed();
  assert.equal(update.status, 200);
  assert.equal(update.body.safety.level, 'normal');
  const result = await response;
  assert.equal(result.status, 409);
  assert.equal(result.body.urgentAction, 'maternity');
  assert.doesNotMatch(result.raw.toString(), /spotting|transcript/i);
  assert.equal(v.posts().length, 0);
  assert.equal(v.turns().filter((turn) => turn.input_mode === 'voice').length, 0);
  assert.deepEqual(
    v.partner.requests().map((r) => r.path),
    [v.listen],
  );
});
