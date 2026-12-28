import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelAccount, select } from './model-harness.mjs';
test('a dropped model response reaches the real request deadline and requires an explicit new turn', async (t) => {
  const v = await modelAccount(t, 'anthropic');
  v.answer(select('listen', 'listen'), {}, { hold: true });
  const start = performance.now();
  const reply = await v.chat('Please listen.');
  assert.equal(reply.assistance.kind, 'unavailable');
  assert.ok(performance.now() - start >= 14900);
  assert.equal(v.calls().length, 1);
  v.proceed();
  const next = await v.chat('I want to talk.');
  assert.equal(next.assistance.kind, 'assisted');
  assert.equal(v.calls().length, 2);
});
