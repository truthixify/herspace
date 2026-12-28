import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speechService, packet } from './speech-harness.mjs';

test('the actual speech deadline cancels a stalled transfer and preserves the turn before the route expires', async (t) => {
  const v = await speechService(t);
  v.apply(v.results(), { ...packet, hold: true });
  const start = performance.now();
  const result = await v.request();
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 14900 && elapsed < 30000, String(elapsed));
  assert.equal(result.status, 200);
  assert.equal(result.body.audioBase64, null);
  assert.equal(v.turns().length, 1);
  assert.equal(v.turns()[0].reply_text, result.body.replyText);
  assert.equal(v.posts().length, 1);
  t.diagnostic('Observed timeout after ' + Math.round(elapsed) + ' ms');
});

test('stalled recognition stops at the recording deadline without creating a response', async (t) => {
  const v = await speechService(t);
  v.apply({ ...v.results(), hold: true }, packet);
  const start = performance.now();
  const result = await v.request();
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 59900 && elapsed < 80000, String(elapsed));
  assert.equal(result.status, 502);
  assert.equal(v.turns().length, 0);
  assert.equal(v.calls().length, 1);
  assert.equal(v.posts().length, 0);
  t.diagnostic('Observed recognition timeout after ' + Math.round(elapsed) + ' ms');
});
