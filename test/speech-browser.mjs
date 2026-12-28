import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { capture, begin, stop } from './voice-harness.mjs';
import { holdControl, packet } from './speech-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

function sound(root, words) {
  const file = join(root, 'test-utterance.aiff');
  if (words) execFileSync('say', ['-o', file, words]);
  const bytes = execFileSync('ffmpeg', [
    '-v',
    'error',
    ...(words
      ? ['-i', file]
      : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=22050:d=1']),
    '-ar',
    '22050',
    '-ac',
    '1',
    '-b:a',
    '48k',
    '-f',
    'mp3',
    '-',
  ]);
  return { ...packet, bytes: bytes.toString('base64') };
}

async function speech(t, viewport) {
  const v = await capture(t, viewport);
  const { page, button, click } = v;
  await v.openMic();
  await page.evaluate(() => {
    window.observed = [];
    const play = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const buffer = this.buffer;
      const row = {
        duration: buffer.duration,
        peak: buffer.getChannelData(0).reduce((n, x) => Math.max(n, Math.abs(x)), 0),
        ended: false,
      };
      window.observed.push(row);
      this.addEventListener('ended', () => (row.ended = true));
      return play.apply(this, args);
    };
  });
  const send = async (message = 'Could you listen?') => {
    await page.getByLabel('Your message').fill(message);
    await click('Send message');
  };
  const record = async () => {
    await click(begin);
    await v.waitForAudio();
    await click(stop);
    await v.review();
    await click('Send recording');
  };
  const posts = () => v.partner.requests().filter((r) => r.path === v.speak);
  const reply = page.locator('.reply > p');
  const enable = async () => {
    await click('Enable spoken replies');
    await button('Mute spoken replies').waitFor();
  };
  return { ...v, send, record, posts, reply, enable };
}
test('a deliberate device choice permits a non-silent decoded reply, replay and immediate stop, with other clients quiet', async (t) => {
  const v = await speech(t, { width: 375, height: 812 });
  const { page, reply, posts, open, click, button, send, enable, record } = v;
  await send();
  const expected = await reply.first().innerText();
  assert.ok(expected);
  assert.equal(posts().length, 0);
  await enable();
  v.apply(v.results('Could you listen?'), sound(v.s.root, expected));
  await record();
  await button('Stop audio').waitFor();
  assert.equal(await reply.nth(1).innerText(), expected);
  assert.deepEqual(
    posts().map((r) => r.body.text),
    [expected],
  );
  const played = await page.evaluate(() => window.observed);
  assert.equal(played.length, 1);
  assert.ok(played[0].duration > 1 && played[0].peak > 0.01);
  await click('Stop audio');
  await button('Replay').waitFor();
  await click('Replay');
  await button('Stop audio').waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('herspace-interruption')));
  await button('Replay').waitFor();
  await page.waitForFunction(
    () => window.observed.length === 2 && window.observed.every((r) => r.ended),
  );
  assert.equal(posts().length, 1);
  await auditScreen(page, 'light', 'Spoken reply and replay');
  const other = await open(v.a.client('web'));
  await other.click('Friend');
  await other.button('Enable spoken replies').waitFor();
  await other.page.getByLabel('Your message').fill('Please listen.');
  await other.click('Send message');
  await other.page.locator('.reply > p').nth(2).waitFor();
  assert.equal(posts().length, 1);
  await other.close();
  await click('Replay');
  await button('Stop audio').waitFor();
  await click('Mute spoken replies');
  await button('Enable spoken replies').waitFor();
  await page.waitForFunction(() => window.observed.every((r) => r.ended));
  assert.equal(await button('Replay').count(), 0);
  await send('Still muted');
  await reply.nth(3).waitFor();
  assert.equal(posts().length, 1);
  await v.close();
});
test('silent decoded audio and failed requests show the readable response without a false unassessed warning', async (t) => {
  const v = await speech(t, { width: 320, height: 690 });
  const { page, send, posts, reply, enable, button } = v;
  await enable();
  v.apply(v.results(), sound(v.s.root));
  await send();
  await page.getByText(/Couldn’t play this reply/).waitFor();
  assert.equal(await reply.first().innerText(), posts()[0].body.text);
  assert.equal(await page.getByText(/recording could not be assessed/).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.observed), []);
  await auditScreen(page, 'light', 'Playback unavailable');
  v.apply(v.results(), { status: 504 });
  await send('Can you listen again?');
  await page.getByText(/Spoken reply unavailable/).waitFor();
  assert.equal(await reply.nth(1).innerText(), posts()[1].body.text);
  assert.equal(await button('Replay').count(), 0);
  assert.equal(await page.getByText(/recording could not be assessed/).count(), 0);
  await v.close();
});
test('mute in flight ends speech and a second client can stop playback', async (t) => {
  const v = await speech(t);
  const { page, send, click, reply, enable, button } = v;
  const { wait } = holdControl(v.a, v.partner);
  await enable();
  const voice = sound(v.s.root, 'Use the replay control to read this sentence again.');
  v.apply(v.results(), { ...voice, hold: true });
  await send();
  await wait(v.speak);
  await click('Mute spoken replies');
  await button('Enable spoken replies').waitFor();
  await reply.first().waitFor();
  assert.equal(await button('Replay').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.observed), []);
  await enable();
  v.apply(v.results(), voice);
  await send('Please listen.');
  await button('Stop audio').waitFor();
  const other = v.a.client('web');
  assert.equal(
    (await other.send('profile', { method: 'PATCH', body: { voice_enabled: 0 } })).status,
    200,
  );
  await button('Enable spoken replies').waitFor();
  assert.equal(await button('Replay').count(), 0);
  await page.waitForFunction(() => window.observed.length === 1 && window.observed[0].ended);
  await v.close();
});
test('silence and recognition timeout leave typing, check-in and urgent help available', async (t) => {
  const v = await speech(t);
  const { page, button, record, stored } = v;
  for (const result of [v.results(''), { status: 504 }]) {
    v.apply(result, packet);
    await record();
    await page.getByText(/recording could not be assessed/).waitFor();
    await v.cleared();
    assert.ok(await page.getByLabel('Your message').isEnabled());
    assert.ok(await button('Quick check-in').isEnabled());
    assert.equal(
      await page.locator('main').getByRole('button', { name: 'Get urgent help' }).count(),
      1,
    );
    assert.equal(stored(), 0);
    assert.equal(v.posts().length, 0);
  }
  assert.equal(v.calls().length, 2);
  await v.close();
});
