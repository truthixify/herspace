import { test } from 'node:test';
import assert from 'node:assert/strict';
import { select, modelAccount, routes, response } from './model-harness.mjs';
import { addDays } from '../src/domain/dates.ts';
import { untilValue } from './index-harness.mjs';

test('Homegirl answers a name question directly and never greets over an urgent warning', async (t) => {
  const { chat, calls } = await modelAccount(t, 'openai', false);
  const intro = await chat('What’s your name?');
  assert.equal(intro.replyText, 'I’m Homegirl. What’s on your mind?');
  assert.deepEqual(intro.suggestedActivities, []);
  const urgent = await chat('Hi Homegirl, I have chest pain');
  assert.equal(urgent.safetyLevel, 'urgent');
  assert.doesNotMatch(urgent.replyText, /Homegirl|mind\?/);
  assert.deepEqual(urgent.suggestedActivities, []);
  assert.deepEqual(calls(), []);
});

for (const provider of routes) {
  test(provider + ' cannot turn a request to just listen into a plan', async (t) => {
    const { answer, calls, chat } = await modelAccount(t, provider);
    answer(select('listen', 'plan'));
    const declined = await chat('Please just listen.');
    assert.equal(declined.assistance.kind, 'invalid');
    assert.deepEqual(declined.suggestedActivities, []);
    assert.match(declined.replyText, /I’m here with you/);
    assert.equal(calls().length, 1);
    answer(select('listen', 'listen'));
    const accepted = await chat('Please just listen.');
    assert.equal(accepted.assistance.kind, 'assisted');
    assert.deepEqual(accepted.suggestedActivities, []);
    assert.equal(calls().length, 2);
  });

  test(
    provider + ' binds a reviewed route to one validated calendar and one history decision',
    async (t) => {
      const v = await modelAccount(t, provider, false);
      const { a, answer, decision, allow, chat, db, role, path, calls, date } = v;
      const prior = await decision();
      assert.equal(prior.enabled, false);
      assert.equal(prior.detail, role.model);
      assert.ok(prior.retention && prior.removal);
      if (provider === 'openrouter') assert.equal(prior.recipient, 'OpenRouter via reviewed');
      const period = await a.web.captured('periods', { start_date: date, flow_intensity: 'light' });
      assert.equal(period.status, 200, period.body.error);
      const id = await v.outcome();
      assert.equal((await chat('What helped my cramps?')).assistance.kind, 'off');
      assert.deepEqual(calls(), []);
      await allow(true);
      const calendar = select('calendar', 'listen');
      answer(calendar);
      const when = await chat('What cycle day am I on?');
      assert.deepEqual(when.assistance, {
        kind: 'assisted',
        provider,
        model: role.model,
        downstream: role.downstream ?? null,
        selection: calendar,
      });
      assert.match(when.replyText, /^You’re on day 1/);
      assert.doesNotMatch(when.replyText, /I’m here with you/);
      assert.match(when.replyText, /day 1 of an estimated/);
      assert.deepEqual(when.suggestedActivities, []);
      assert.equal(when.lookup, null);
      const history = select('history', 'plan');
      answer(history);
      const result = await chat('What helped my cramps last time?');
      assert.deepEqual(result.assistance, { ...when.assistance, selection: history });
      assert.equal(result.lookup.source.id, id);
      assert.equal(result.lookup.route, 'history');
      assert.match(result.replyText, /^On .+?, you marked .+ as helpful\./);
      assert.doesNotMatch(result.replyText, /Let’s look/);
      assert.match(result.replyText, /4 before and 2 after/);
      assert.doesNotMatch(result.replyText, /cycle day/);
      assert.equal(calls().length, 2);
      for (const r of calls()) {
        assert.equal(r.path, path);
        assert.equal(r.method, 'POST');
        const schema =
          r.body.output_config?.format.schema ??
          r.body.generationConfig?.responseJsonSchema ??
          r.body.response_format?.json_schema.schema;
        assert.equal(schema.additionalProperties, false);
        assert.deepEqual(schema.required, ['opening', 'focus', 'activityId']);
        assert.ok(schema.properties.focus.enum.includes('history'));
        if (provider === 'openrouter')
          assert.deepEqual(r.body.provider, {
            only: ['reviewed'],
            order: ['reviewed'],
            allow_fallbacks: false,
            require_parameters: true,
          });
        if (provider === 'anthropic') assert.equal(r.headers['anthropic-version'], '2023-06-01');
        if (provider === 'openai') assert.equal(r.body.store, false);
        const serialized = JSON.stringify(r.body);
        for (const excluded of [
          id,
          role.connection,
          a.row.environment,
          period.body.period.id,
          date,
          'Private observation',
          '4 before and 2 after',
          'authorization',
        ])
          assert.equal(serialized.includes(excluded), false, excluded);
      }
      const state = await v.state();
      for (const turn of [when, result]) {
        assert.deepEqual(
          state.conversations.find((c) => c.id === turn.id).assistance,
          turn.assistance,
        );
        const row = db
          .prepare('SELECT * FROM conversation_choices WHERE conversation_id=?')
          .get(turn.id);
        assert.match(row.response_digest, /^[0-9a-f]{64}$/);
        assert.deepEqual(JSON.parse(row.outcome), turn.assistance);
        assert.equal(JSON.stringify(turn).includes(row.response_digest), false);
      }
      const invalid = provider === 'google-gemini' ? { modelVersion: 'other' } : { model: 'other' };
      answer(history, invalid);
      assert.equal((await chat('What helped my cramps last time?')).assistance.kind, 'invalid');
      answer(history, {}, { status: 503 });
      const failed = await chat('What helped my cramps last time?');
      assert.equal(failed.assistance.kind, 'unavailable');
      assert.equal(failed.lookup.source.id, id);
      assert.match(failed.replyText, /4 before and 2 after/);
      assert.equal(calls().length, 4);
      assert.equal(new Set(calls().map((r) => r.path)).size, 1);
    },
  );
  test(
    provider +
      ' refuses medical prose, unknown fields, unsuitable activities, conflicting focus and incomplete replies without a resend',
    async (t) => {
      const { answer, chat, role, calls, state, outcome } = await modelAccount(t, provider);
      const selected = select('care', 'pain', 'slow-breath');
      answer(selected);
      const accepted = await chat('I have mild cramps.');
      assert.equal(accepted.assistance.kind, 'assisted');
      assert.equal(accepted.suggestedActivities[0].id, 'slow-breath');
      const badFinish =
        provider === 'anthropic'
          ? { stop_reason: 'max_tokens' }
          : provider === 'google-gemini'
            ? { candidates: [{ finishReason: 'SAFETY' }] }
            : { choices: [{ finish_reason: 'length' }] };
      const examples = [
        ['Take 400 mg. You have an illness.'],
        [{ ...selected, medicalConclusion: 'You have an illness.' }],
        [{ ...selected, record: 'not-approved' }],
        [select('care', 'pain', 'unknown-id')],
        [select('calendar')],
        [select('listen', 'nausea')],
        [select('care')],
        [select('listen', 'listen', 'slow-breath')],
        [null],
        [selected, badFinish],
        [selected, { error: { message: 'hidden' } }],
        [selected, {}, { body: {} }],
        [selected, {}, { body: { ...response(role, selected), extra: 'x'.repeat(66000) } }],
      ];
      if (provider === 'openrouter')
        examples.push(
          [selected, { provider: 'Not approved' }],
          [selected, { provider: undefined }],
        );
      for (const [choice, patch, reply] of examples) {
        answer(choice, patch, reply);
        const count = calls().length;
        const result = await chat('I have mild cramps.');
        assert.deepEqual(result.assistance, { kind: 'invalid' });
        assert.doesNotMatch(JSON.stringify(result), /400 mg|illness|unknown-id|not-approved/);
        assert.equal(calls().length, count + 1);
      }
      await outcome(-1);
      answer(selected);
      const rejected = await chat('I have mild cramps.');
      assert.equal(rejected.assistance.kind, 'invalid');
      assert.equal(
        rejected.suggestedActivities.some((a) => a.id === 'slow-breath'),
        false,
      );
      const count = calls().length;
      assert.equal((await chat('I have sudden severe abdominal pain')).safetyLevel, 'urgent');
      assert.equal(calls().length, count);
      assert.equal((await state()).conversations.at(-1).assistance, null);
    },
  );
}
test('a decision withdrawn in flight cannot affect the next reply or authorize a second request', async (t) => {
  const v = await modelAccount(t);
  v.answer(select('listen', 'listen'), {}, { hold: true });
  const action = v.a.web.send('companion/chat', { body: { text: 'Please listen.' } });
  try {
    await untilValue(() => v.calls().length === 1);
    await v.allow(false);
  } finally {
    v.proceed();
  }
  const result = await action;
  assert.equal(result.status, 409);
  assert.match(result.body.error, /sharing choice changed/);
  assert.deepEqual((await v.state()).conversations, []);
  assert.equal((await v.chat('Please listen.')).assistance.kind, 'off');
  assert.equal(v.calls().length, 1);
});

test('a choice actually changes the visible reply and selected activity without changing the question', async (t) => {
  const v = await modelAccount(t);
  const text = 'I’m worried about mild cramps';
  v.answer(select('care', 'worried', 'slow-breath'));
  const first = await v.chat(text);
  v.answer(select('listen', 'listen'));
  const second = await v.chat(text);
  assert.equal(first.assistance.kind, 'assisted');
  assert.equal(second.assistance.kind, 'assisted');
  assert.match(first.replyText, /weighing on you/);
  assert.equal(first.suggestedActivities[0].id, 'slow-breath');
  assert.notEqual(second.replyText, first.replyText);
  assert.deepEqual(second.suggestedActivities, []);
  assert.match(second.replyText, /I’m here with you/);
  const before = v.calls().length;
  const cautious = await v.chat('I am dizzy and need to sit');
  assert.equal(cautious.safetyLevel, 'caution');
  assert.equal(cautious.assistance.kind, 'blocked');
  assert.deepEqual(cautious.suggestedActivities, []);
  assert.equal(v.calls().length, before);
});

for (const withdrawn of [false, true])
  test(
    'a safety change during a model request suppresses the reply and rechecks the original message' +
      (withdrawn ? ' even when sharing was also withdrawn' : ''),
    async (t) => {
      const v = await modelAccount(t);
      v.answer(select('listen', 'listen'), {}, { hold: true });
      const action = v.a.web.send('companion/chat', {
        body: { text: 'Please listen. I am spotting.' },
      });
      try {
        await untilValue(() => v.calls().length === 1);
        const changed = await v.a.client('ios').captured('logs', {
          pregnancy_context: 'uncertain',
          mood: 'calm',
        });
        assert.equal(changed.status, 200);
        assert.equal(changed.body.safety.level, 'normal');
        if (withdrawn) await v.allow(false);
      } finally {
        v.proceed();
      }
      const result = await action;
      assert.equal(result.status, 409);
      assert.equal(result.body.urgentAction, 'maternity');
      if (withdrawn) assert.match(result.body.error, /sharing choice changed/);
      assert.equal(result.body.replyText, undefined);
      assert.doesNotMatch(result.raw.toString(), /spotting/i);
      assert.equal(v.calls().length, 1);
      assert.equal(
        (await v.state()).conversations.filter((turn) => turn.input_mode === 'text').length,
        0,
      );
    },
  );

test('free text about a pregnancy and spotting interrupts the turn without starting an episode', async (t) => {
  const v = await modelAccount(t);
  const recorded = await v.a.web.captured('periods', {
    start_date: v.date,
    flow_intensity: 'light',
  });
  assert.equal(recorded.status, 200);
  const before = await v.state();
  assert.ok(before.cycle);
  v.answer(select('listen'));
  const turn = await v.chat('My pregnancy test was positive and I’m spotting.');
  assert.equal(turn.safetyLevel, 'urgent');
  assert.equal(turn.safety.guidance, 'maternity');
  assert.deepEqual(turn.suggestedActivities, []);
  assert.deepEqual(v.calls(), []);
  const next = await v.state();
  assert.ok(next.safetyNotice);
  assert.equal(next.episodeId, null);
  assert.equal(next.trackingStatus, 'cycle');
  assert.equal(next.pregnancyContext, null);
  assert.deepEqual(next.cycle, before.cycle);
});

test('fertility and cycle questions use only the matching estimate with and without model assistance', async (t) => {
  const v = await modelAccount(t, 'openai', false);
  const recorded = await v.a.web.captured('periods', {
    start_date: v.date,
    flow_intensity: 'light',
  });
  assert.equal(recorded.status, 200);
  const { cycle } = await v.state();
  const checkWindow = (result) => {
    assert.deepEqual(result.suggestedActivities, []);
    assert.ok(result.replyText.includes(cycle.fertileWindow.start));
    assert.ok(result.replyText.includes(cycle.fertileWindow.end));
    assert.match(result.replyText, /estimate/i);
    assert.match(result.replyText, /can’t confirm ovulation or prevent pregnancy/i);
  };
  checkWindow(await v.chat('When might I ovulate?'));
  assert.deepEqual(v.calls(), []);
  await v.allow(true);
  v.answer(select('calendar', 'plan'));
  const assisted = await v.chat('When is my fertile window?');
  assert.equal(assisted.assistance.kind, 'assisted');
  checkWindow(assisted);
  const status = await v.chat('Could I be pregnant?');
  assert.equal(status.safetyLevel, 'normal');
  assert.equal(status.assistance.kind, 'assisted');
  assert.deepEqual(status.suggestedActivities, []);
  assert.match(status.replyText, /can’t tell/i);
  assert.doesNotMatch(status.replyText, /day [0-9]|estimated for/);
  assert.doesNotMatch(
    JSON.stringify(v.calls().at(-1).body),
    /menstrual|follicular|ovulatory|luteal/i,
  );
  const start = await v.a.client('ios').captured('pregnancies', { dueDate: addDays(v.date, 150) });
  assert.equal(start.status, 200);
  assert.ok(start.body.pregnancy);
  const held = await v.chat('When should my next period start?');
  assert.equal(held.assistance.kind, 'assisted');
  assert.match(held.replyText, /paused/);
  assert.deepEqual(held.suggestedActivities, []);
  assert.doesNotMatch(held.replyText, /week [0-9]|day [0-9]|\d{4}-\d\d-\d\d/i);
  assert.doesNotMatch(
    JSON.stringify(v.calls().at(-1).body),
    /trimester|menstrual|follicular|ovulatory|luteal/i,
  );
  const dated = await v.chat('How many weeks along am I?');
  assert.match(dated.replyText, new RegExp('week ' + start.body.pregnancy.gestationalWeeks));
  assert.equal(v.calls().length, 4);
  assert.equal((await v.state()).episodeId, start.body.episodeId);
});

test('a changed tracking choice withdraws old estimates in Homegirl and keeps the original in History', async (t) => {
  const v = await modelAccount(t, 'openai', false);
  const phone = v.a.client('ios');
  assert.equal(
    (await phone.captured('periods', { start_date: v.date, flow_intensity: 'light' })).status,
    200,
  );
  const previous = await v.chat('When is my next period?');
  const expected = (await v.state()).cycle.nextPeriodDate;
  assert.ok(previous.replyText.includes(expected));
  const currentReply = async () =>
    (await v.state()).conversations.find((c) => c.id === previous.id);
  assert.equal((await currentReply()).reply_text, previous.replyText);
  const withheld = async () => {
    const hidden = await currentReply();
    assert.ok(!hidden.reply_text.includes(expected));
    assert.match(hidden.reply_text, /History/);
    assert.deepEqual(hidden.suggested_activities_json, []);
    assert.equal(hidden.audio_available, 0);
    const original = await phone.send('history/conversation/' + previous.id);
    assert.equal(original.status, 200);
    assert.equal(original.body.value.reply_text, previous.replyText);
  };
  const entry = await phone.captured('logs', { pregnancy_context: 'uncertain' });
  assert.equal(entry.status, 200);
  await withheld();
  assert.equal(
    (
      await phone.send('profile', {
        method: 'PATCH',
        body: {
          tracking_preference: 'cycle',
          resume_estimates: (await v.state()).profile.cycle_hold,
        },
      })
    ).status,
    200,
  );
  await withheld();
  assert.ok((await v.chat('When is my next period?')).replyText.includes(expected));
  const started = await phone.captured('pregnancies', { dueDate: addDays(v.date, 120) });
  assert.equal(started.status, 200);
  await withheld();
  assert.ok(!(await v.state()).conversations.some((c) => c.reply_text.includes(expected)));
  assert.deepEqual(v.calls(), []);
});

test('the companion keeps paused dates out of replies and uses only newly resumed cycles', async (t) => {
  const v = await modelAccount(t, 'openai', false);
  const phone = v.a.client('android');
  const period = (day) => phone.captured('periods', { start_date: day, flow_intensity: 'medium' });
  assert.equal((await period(addDays(v.date, -23))).status, 200);
  const started = await phone.captured('pregnancies', { dueDate: addDays(v.date, 120) });
  assert.equal(started.status, 200);
  const change = async (revision, action, fields = {}) => {
    const reply = await phone.send('pregnancies/' + started.body.episodeId, {
      method: 'PATCH',
      headers: { 'If-Match': '"' + revision + '"' },
      body: { action, ...fields },
    });
    assert.equal(reply.status, 200, reply.body.error);
    return reply.body;
  };
  const withheld = async (text) => {
    const reply = await v.chat(text);
    assert.deepEqual(reply.suggestedActivities, []);
    assert.doesNotMatch(reply.replyText, /\d{4}-\d\d-\d\d|(?:day|week) \d|trimester|congratulat/i);
    return reply.replyText;
  };
  assert.equal((await change(1, 'pause')).trackingStatus, 'paused');
  assert.match(await withheld('How far along am I?'), /paused/);
  assert.match(await withheld('When is my fertile window?'), /paused/);
  assert.equal((await change(2, 'end', { support: 'recovery' })).trackingStatus, 'recovery');
  await withheld('When should my period start?');
  const back = await change(3, 'cycle');
  assert.equal(back.pregnancyContext, 'recent');
  assert.equal(back.cycle, null);
  assert.match(await withheld('Am I ovulating?'), /recorded period start/);
  assert.equal((await period(v.date)).status, 200);
  const current = await v.state();
  assert.equal(current.cycle.cycleDay, 1);
  assert.equal(current.pregnancyContext, 'recent');
  const recent = await v.chat('When is my next period?');
  assert.ok(recent.replyText.includes(current.cycle.nextPeriodDate));
  assert.doesNotMatch(recent.replyText, /trimester|due date|pregnant|week \d/i);
  const choice = await phone.send('profile', {
    method: 'PATCH',
    body: { tracking_preference: 'wellbeing' },
  });
  assert.equal(choice.status, 200);
  await withheld('When might I ovulate?');
  assert.deepEqual(v.calls(), []);
});
