import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { capture, begin, stop, speechOwner } from './voice-harness.mjs';
import { isolatedInstall } from './installed-harness.mjs';
import { monoWave } from '../www/src/voice/clip.ts';
import { holdControl, packet } from './speech-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

function utterance(root, words) {
  const mac = process.platform === 'darwin';
  const file = join(root, mac ? 'test-utterance.aiff' : 'test-utterance.wav');
  if (mac) execFileSync('say', ['-o', file, words]);
  else execFileSync('espeak-ng', ['-w', file, words]);
  return file;
}

function sound(root, words) {
  const bytes = execFileSync('ffmpeg', [
    '-v',
    'error',
    ...(words
      ? ['-i', utterance(root, words)]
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

test('phone integration submits exactly the reviewed native samples, rejects silent output and stops playback on withdrawal', async (t) => {
  let pending;
  let played;
  const releases = [];
  const chunks = [];
  let samples;
  const view = await isolatedInstall(t, 'android', {
    goal: 'cycle',
    audio(method, value) {
      if (method === 'voiceReady') return { allowed: true, capture: true };
      const { id } = value;
      if (method === 'beginRecording') {
        assert.equal(pending, undefined);
        pending = id;
      } else if (method === 'endRecording') {
        assert.equal(id, pending);
        return { rate: 16000, frames: samples.length / 2, limit: false };
      } else if (method === 'recordingPart') {
        assert.equal(id, pending);
        return { data: samples.subarray(value.offset, value.offset + 8192).toString('base64') };
      } else if (method === 'discardRecording') {
        assert.equal(id, pending);
        pending = undefined;
      } else if (method === 'speechPart') {
        assert.equal(value.offset, Buffer.concat(chunks).length);
        chunks.push(Buffer.from(value.data, 'base64'));
      } else if (method === 'playReply') played = id;
      else if (method === 'stopReply') releases.push(id);
      else assert.fail('Unexpected voice operation');
      return {};
    },
  });
  const { s, page, button, click, app } = view;
  const owner = await speechOwner(t, view);
  const prompt = 'Could you listen?';
  const source = utterance(s.root, prompt);
  samples = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    source,
    '-ar',
    '16000',
    '-ac',
    '1',
    '-f',
    's16le',
    '-',
  ]);
  const wav = Buffer.from(monoWave(samples.length / 2, 16000));
  samples.copy(wav, 44);
  await page.reload();
  await click('Homegirl');
  const text = async (message) => {
    await page.getByLabel('Your message').fill(message);
    await click('Send message');
  };
  const reply = page.locator('.reply > p');
  await text(prompt);
  const wording = await reply.first().innerText();
  await click('Enable spoken replies');
  await button('Mute spoken replies').waitFor();
  owner.apply(owner.results(prompt), sound(s.root));
  await text('Please speak.');
  await page.getByText(/Couldn’t play this reply/).waitFor();
  assert.equal(chunks.length, 0);
  const output = sound(s.root, wording);
  owner.apply(owner.results(prompt), output);
  await click(begin);
  await click(stop);
  await button('Send recording').waitFor();
  assert.equal(owner.calls().length, 0);
  assert.equal(pending, undefined);
  await click('Send recording');
  await button('Stop audio').waitFor();
  assert.equal(owner.calls().length, 1);
  assert.equal(owner.calls()[0].digest, createHash('sha256').update(wav).digest('hex'));
  assert.equal(await reply.nth(2).innerText(), wording);
  assert.ok(Buffer.concat(chunks).equals(Buffer.from(output.bytes, 'base64')));
  assert.ok(played);
  await page.evaluate((id) => window.testSpeechUpdate({ id, positionMs: 120 }), played);
  await owner.permit(false);
  await button('Stop audio').waitFor({ state: 'detached' });
  await button('Replay').waitFor({ state: 'detached' });
  assert.deepEqual(releases, [played]);
  assert.deepEqual(app.errors, []);
});
test('a deliberate device choice permits a non-silent decoded reply, replay and immediate stop, with other clients quiet', async (t) => {
  const v = await speech(t, { width: 375, height: 812 });
  const { page, reply, posts, open, click, button, send, enable, record } = v;
  const prompt = 'Who are you?';
  await send(prompt);
  const expected = await reply.first().innerText();
  assert.equal(expected, 'I’m Homegirl. What’s on your mind?');
  assert.equal(posts().length, 0);
  await enable();
  v.apply(v.results(prompt), sound(v.s.root, expected));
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
  await other.click('Homegirl');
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
test('a tracking change prevents delayed speech, stops an active reply and withdraws replay', async (t) => {
  const v = await speech(t);
  const { page, send, click, enable, button, posts } = v;
  const phone = v.a.client('ios');
  const period = await phone.captured('periods', {
    start_date: v.setup.date,
    flow_intensity: 'light',
  });
  assert.equal(period.status, 200);
  await enable();
  v.apply(
    v.results(),
    sound(v.s.root, 'This sentence has enough audio to stop a spoken reply before the last word.'),
  );
  await page.evaluate(() => {
    const request = window.fetch;
    window.fetch = async (...args) => {
      const result = await request(...args);
      if (result.url.endsWith('/api/companion/chat')) {
        window.fetch = request;
        await new Promise((resolve) => {
          window.releaseAnswer = resolve;
        });
      }
      return result;
    };
  });
  const ask = () => send('When is my next period?');
  await ask();
  await page.waitForFunction(() => !!window.releaseAnswer);
  assert.equal(posts().length, 1);
  const hold = await phone.captured('logs', { pregnancy_context: 'uncertain' });
  assert.equal(hold.status, 200);
  const retired = page.getByText(/This reply used earlier tracking settings/);
  await retired.first().waitFor();
  await page.evaluate(() => window.releaseAnswer());
  await page.waitForFunction(() => !document.querySelector('[aria-label="Your message"]').value);
  await page.getByLabel('Your message').fill('Another question');
  await page.waitForFunction(() => !document.querySelector('[aria-label="Send message"]').disabled);
  assert.deepEqual(await page.evaluate(() => window.observed), []);
  assert.equal(await button('Replay').count(), 0);
  assert.ok(await button('Mute spoken replies').isVisible());
  await ask();
  await button('Stop audio').waitFor();
  assert.equal((await phone.captured('pregnancies', {})).status, 200);
  await retired.nth(1).waitFor();
  await page.waitForFunction(() => window.observed.length === 1 && window.observed[0].ended);
  assert.equal(await button('Replay').count(), 0);
  assert.equal(await button('Stop audio').count(), 0);
  await click('Mute spoken replies');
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
      0,
    );
    assert.equal(await button('Get urgent help').count(), 1);
    assert.ok(await button('Get urgent help').isEnabled());
    assert.equal(stored(), 0);
    assert.equal(v.posts().length, 0);
  }
  assert.equal(v.calls().length, 2);
  await v.close();
});

test('while listening for a voice note, another device can raise safety without playing a stale answer', async (t) => {
  const v = await speech(t, { width: 375, height: 812 });
  const { page, button, enable, record, posts } = v;
  const { wait, proceed } = holdControl(v.a, v.partner);
  await enable();
  v.apply({ ...v.results('I noticed spotting'), hold: true }, packet);
  await record();
  try {
    await wait(v.listen);
    const context = await v.a.client('ios').captured('logs', {
      pregnancy_context: 'recent',
      mood: 'calm',
    });
    assert.equal(context.status, 200);
    assert.equal(context.body.safety.level, 'normal');
  } finally {
    proceed();
  }
  const urgent = page.locator('.priority-care .urgent[role="alert"]');
  await urgent.waitFor();
  assert.match(await urgent.innerText(), /maternity unit immediately/);
  assert.equal(await button('Replay').count(), 0);
  assert.equal(posts().length, 0);
  assert.equal(v.stored(), 0);
  assert.deepEqual(await page.evaluate(() => window.observed), []);
  assert.equal(await page.getByText('I noticed spotting').count(), 0);
  await v.close();
});
