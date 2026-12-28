import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, begin } from './voice-harness.mjs';
import { captureLimitMs } from '../src/domain/audio-format.ts';

test('two minutes of wall time stop the foreground microphone into review without a send', async (t) => {
  const { openMic, click, waitForAudio, page, review, sent, calls, stored, cleared, close } =
    await capture(t);
  await openMic();
  await click(begin);
  await waitForAudio();
  await page
    .getByText(/Time limit reached.*2:00.*WebM/)
    .waitFor({ timeout: captureLimitMs + 6300 });
  await review();
  const info = await page.evaluate(() => window.voiceInput.fingerprint);
  assert.ok(info.bytes > 0 && info.bytes < 10 * 1024 * 1024);
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  assert.equal(calls().length, 0);
  await click('Discard');
  await cleared();
  await close();
});
