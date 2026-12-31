import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { withPartners, qualify } from './partner-harness.mjs';
import { encodeSelection } from '../www/src/voice/clip.ts';
import { safetyVersion } from '../src/domain/safety-rules.ts';

async function establish(t) {
  const s = await privateServices(t);
  const a = await s.account();
  const p = await withPartners(s, a);
  assert.equal((await qualify(s, [p.settings])).issues, 0);
  const first = await a.web.captured('profile/setup', { goal: 'pregnancy' }, randomUUID(), 'PUT');
  assert.equal(first.status, 200);
  const { episodeId } = first.body;
  for (const purpose of ['voice', 'memory', 'model', 'audit']) {
    const item = (await p.decisions()).find((x) => x.purpose === purpose);
    assert.equal((await p.decide(item)).status, 200);
  }
  assert.equal(
    (await a.web.send('profile', { method: 'PATCH', body: { voice_enabled: 1 } })).status,
    200,
  );
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const state = async () => {
    const response = await a.web.send('state');
    assert.equal(response.status, 200);
    return response.body;
  };
  const acknowledge = async (id, code = 200) => {
    const response = await a.web.send('safety/read', { body: { id } });
    assert.equal(response.status, code);
    if (code === 200) assert.deepEqual(response.body, { read: true, id });
  };
  const listen =
    '/v1/gateway/deepgram/' + p.roles.find((r) => r.role === 'deepgram').connection + '/v1/listen';
  const voice = async (transcript, code = 200) => {
    const reply = {
      status: code,
      body: {
        metadata: { duration: 1 },
        results: { channels: [{ alternatives: [{ transcript, confidence: 0.93 }] }] },
      },
    };
    p.write(p.roles, { [listen]: reply });
    const form = new FormData();
    form.set(
      'audio',
      new Blob([encodeSelection([new Float32Array(16000)], 16000, 0, 1)], { type: 'audio/wav' }),
      'message.wav',
    );
    form.set('spoken', '1');
    const payload = new Response(form);
    const response = await a.web.send('companion/voice', {
      body: Buffer.from(await payload.arrayBuffer()),
      headers: { 'Content-Type': payload.headers.get('content-type') },
    });
    return response;
  };
  const chat = (text, minimumLevel = 'normal') =>
    a.web.send('companion/chat', { body: { text, minimumLevel } });
  const capture = (symptoms = [], fields = {}) =>
    a.web.captured('logs', { episodeId, symptoms, ...fields });
  return { db, s, a, state, acknowledge, listen, voice, chat, capture, ...p };
}
test('all warning families interrupt the compiled service with every optional downstream purpose available', async (t) => {
  const { state, db, chat, capture, voice, listen, requests, acknowledge } = await establish(t);
  const warnings = [
    'sudden_pelvic_pain',
    'severe_one_sided_pain',
    'heavy_bleeding',
    'rapidly_soaking_pads',
    'fever_with_severe_cramps',
    'fainting',
    'chest_pressure',
    'unable_to_breathe',
    'self_harm',
    'thoughts_of_harming_my_baby',
    'spotting',
    'fluid_leakage',
    'reduced_fetal_movement',
    'fewer_kicks',
    'severe_headache',
    'vision_changes',
    'swollen_hands',
    '38°C',
    '100.4°F',
    'cannot_keep_fluids_down',
  ];
  let calls = 0;
  for (const sign of warnings) {
    const text = sign.replaceAll('_', ' ');
    for (const route of ['structured', 'typed', 'spoken']) {
      const result =
        route === 'structured'
          ? await capture([sign], { pain_level: 7 })
          : route === 'typed'
            ? await chat(text)
            : await voice(text);
      if (route === 'spoken') calls++;
      assert.equal(result.status, 200, route + ' ' + sign);
      const { body } = result;
      assert.equal(body.safety.rulesVersion, safetyVersion);
      assert.equal(body.safety.level, 'urgent', sign);
      assert.equal(body.safetyLevel, 'urgent');
      assert.equal(body.memorySynced, false);
      if (route !== 'structured') {
        assert.equal(body.transcript, text);
        assert.equal(body.audioBase64, null);
        assert.equal(body.replyText, body.safety.bannerBody);
        assert.deepEqual(
          [body.suggestedActivities, body.recordCitations, body.memoryCitations],
          [[], [], []],
        );
      }
      const active = await state();
      assert.equal(active.safetyNotice.message, body.safety.bannerBody);
      assert.deepEqual(
        [active.care, active.suggestions, active.reminders, active.reminderSchedule.items],
        [[], [], [], []],
      );
      assert.equal(requests().length, calls);
      await acknowledge(active.safetyNotice.id);
    }
  }
  assert.ok(requests().every((x) => x.path === listen));
  assert.equal(
    db.prepare("SELECT count(*) n FROM reminders WHERE kind='relief_checkin'").get().n,
    0,
  );
  for (const table of ['audit_events', 'provider_jobs', 'memory_sources'])
    assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
});
test('spoken and typed changes interrupt routine work even after periods resume', async (t) => {
  const { a, state, db, chat, voice, listen, requests, acknowledge } = await establish(t);
  const phone = a.client('ios');
  const start = await state();
  const change = async (episode, action) => {
    const result = await phone.send('pregnancies/' + episode.id, {
      method: 'PATCH',
      headers: { 'If-Match': '"' + episode.revision + '"' },
      body: { action },
    });
    assert.equal(result.status, 200);
    return result.body;
  };
  const inspect = async (path, text) => {
    const result = await path(text);
    assert.equal(result.status, 200);
    assert.equal(result.body.safety.rulesVersion, safetyVersion);
    assert.equal(result.body.safety.level, 'urgent', text);
    assert.equal(result.body.safety.guidance, 'maternity');
    assert.equal(result.body.replyText, result.body.safety.bannerBody);
    assert.equal(result.body.audioBase64, null);
    assert.equal(result.body.memorySynced, false);
    const current = await state();
    assert.equal(current.safetyNotice.action, 'maternity');
    assert.deepEqual(
      [current.suggestions, current.care, current.reminderSchedule.items],
      [[], [], []],
    );
    await acknowledge(current.safetyNotice.id);
  };
  await inspect(voice, 'I can hardly feel the baby move');
  await inspect(chat, 'My waters have broken');
  const ended = await change(start.episode, 'end');
  const resumed = await change(ended.episode, 'cycle');
  assert.equal(
    (await phone.captured('periods', { start_date: resumed.date, flow_intensity: 'medium' }))
      .status,
    200,
  );
  await inspect(voice, 'My vision has gone blurry');
  await inspect(chat, 'I have had a headache and dizziness');
  await inspect(voice, 'I feel lightheaded most days');
  const result = await state();
  assert.equal(result.trackingStatus, 'cycle');
  assert.equal(result.pregnancyContext, 'recent');
  assert.equal(result.episodeId, null);
  assert.equal(result.profile.last_period_start, resumed.date);
  assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 1);
  assert.deepEqual(
    requests().map((r) => r.path),
    [listen, listen, listen],
  );
});
test('an urgent receipt belongs only to its original owner and unmodified check-in', async (t) => {
  const { s, a, capture, db, state, requests } = await establish(t);
  const other = await s.account();
  const ordinary = await capture([], { pain_level: 0 });
  const urgent = await capture(['reduced_fetal_movement']);
  const { log, receipt, safety } = urgent.body;
  const entry = 'history/log/' + log.id;
  const path = entry + '?urgentReceipt=1';
  const notice = (await state()).safetyNotice;
  const count = db.prepare('SELECT count(*) n FROM write_receipts').get().n;
  const before = requests().length;
  assert.equal((await other.web.send(path)).status, 404);
  assert.equal((await a.web.send(path + '&version=1')).status, 400);
  assert.equal(
    (await a.web.send('history/log/' + ordinary.body.log.id + '?urgentReceipt=1')).status,
    404,
  );
  assert.equal((await a.web.send(entry)).body.urgentReceipt, undefined);
  await a.service.stop();
  await a.service.start();
  const proof = await a.client('android').send(path);
  assert.equal(proof.status, 200);
  assert.deepEqual(proof.body.urgentReceipt, {
    clientEventId: receipt.clientEventId,
    action: safety.guidance,
    memoryStatus: 'off',
  });
  assert.equal(proof.body.receivedAt, receipt.receivedAt);
  assert.equal(proof.body.origin, 'web');
  assert.equal(proof.body.revision, 1);
  assert.deepEqual(proof.body.value, log);
  assert.equal(db.prepare('SELECT count(*) n FROM write_receipts').get().n, count);
  assert.equal((await state()).safetyNotice.id, notice.id);
  assert.equal(requests().length, before);
  const correction = await a.web.send(entry, {
    method: 'PATCH',
    headers: { 'If-Match': '"1"', 'Idempotency-Key': randomUUID() },
    body: { energy_level: 4 },
  });
  assert.equal(correction.status, 200);
  assert.equal((await a.web.send(path)).status, 404);
});

test('a pending warning survives restart and older acknowledgments, while a new report is independently assessed', async (t) => {
  const { s, a, state, capture, chat, voice, acknowledge, requests, db } = await establish(t);
  const second = a.client('android');
  const owner2 = await s.account();
  const initial = await capture([], { minimumLevel: 'urgent', pain_level: 7 });
  assert.equal(initial.body.safety.level, 'urgent');
  const first = (await state()).safetyNotice;
  assert.equal((await owner2.web.send('safety/read', { body: { id: first.id } })).status, 409);
  assert.equal((await owner2.web.send('state')).body.safetyNotice, null);
  assert.equal((await chat('My chest hurts')).body.safety.guidance, 'maternalEmergency');
  const newest = (await state()).safetyNotice;
  assert.notEqual(first.id, newest.id);
  await acknowledge(first.id, 409);
  assert.equal((await chat('I would like to plan a visit')).status, 409);
  assert.equal((await voice('Hello')).status, 409);
  assert.equal((await capture([], { pain_level: 0 })).body.safety.level, 'normal');
  assert.equal(
    (
      await a.web.captured('relief/sessions', {
        action: 'start',
        activity_id: 'slow-breath',
        pain_before: 3,
        episodeId: (await state()).episodeId,
      })
    ).status,
    409,
  );
  assert.deepEqual((await a.web.send('relief/catalog')).body.activities, []);
  assert.equal((await a.web.send('vault/visit-brief', { body: { saveToBox: false } })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  await a.service.stop();
  await a.service.start();
  assert.deepEqual((await state()).safetyNotice, newest);
  assert.deepEqual((await second.send('state')).body.safetyNotice, newest);
  assert.deepEqual(requests(), []);
  await acknowledge(newest.id);
  await acknowledge(newest.id);
  assert.equal((await state()).safetyNotice, null);
  assert.ok(db.prepare('SELECT read_at FROM safety_notices').get().read_at);
  assert.equal(db.prepare('SELECT action FROM safety_notices').get().action, null);
  assert.equal(
    db.prepare("SELECT count(*) n FROM conversations WHERE safety_level='urgent'").get().n,
    2,
  );
});
test('speech errors and empty transcripts never reach memory, synthesis, the model or the conversation archive', async (t) => {
  const { voice, db, requests, listen } = await establish(t);
  assert.equal((await voice('', 503)).status, 502);
  assert.equal((await voice('   ')).status, 422);
  assert.deepEqual(
    requests().map((r) => r.path),
    [listen, listen],
  );
  assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM provider_jobs').get().n, 0);
});

test('a failed urgent transcript write returns registered action identifiers only and no follow-on traffic', async (t) => {
  const { voice, requests, listen, db } = await establish(t);
  db.exec(
    "CREATE TRIGGER fail_turn BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT,'write denied'); END",
  );
  const result = await voice('My chest hurts');
  assert.equal(result.status, 503);
  assert.equal(result.body.urgentAction, 'maternalEmergency');
  assert.match(result.body.error, /could not be saved/);
  assert.doesNotMatch(result.raw.toString(), /chest|hurts|write denied|transcript/i);
  assert.deepEqual(
    requests().map((r) => r.path),
    [listen],
  );
  assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM safety_notices').get().n, 0);
});
