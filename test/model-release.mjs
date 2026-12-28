import { test } from 'node:test';
import assert from 'node:assert/strict';
import { select, modelAccount, routes, response } from './model-harness.mjs';
import { untilValue } from './index-harness.mjs';

for (const provider of routes) {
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
      assert.match(when.replyText, /I’m here with you/);
      assert.match(when.replyText, /day 1 of an estimated/);
      assert.deepEqual(when.suggestedActivities, []);
      assert.equal(when.lookup, null);
      const history = select('history', 'plan');
      answer(history);
      const result = await chat('What helped my cramps last time?');
      assert.deepEqual(result.assistance, { ...when.assistance, selection: history });
      assert.equal(result.lookup.source.id, id);
      assert.equal(result.lookup.route, 'history');
      assert.match(result.replyText, /Let’s look/);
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
