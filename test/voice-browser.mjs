import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, begin, stop } from './voice-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('a stalled microphone releases the draft and a late stream is stopped without recording', async (t) => {
  const { page, button, click, openMic, cleared, sent, calls, stored, close } = await capture(t);
  await page.clock.install({ time: new Date() });
  await openMic();
  const input = page.getByLabel('Your message');
  await input.fill('Keep my draft');
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const getUserMedia = devices.getUserMedia;
    devices.getUserMedia = async () => {
      devices.getUserMedia = getUserMedia;
      await new Promise((resolve) => (window.finishPermission = resolve));
      window.lateTrack = new MediaStreamTrackGenerator({ kind: 'audio' });
      return new MediaStream([window.lateTrack]);
    };
  });
  await click(begin);
  await button('Waiting for mic…').waitFor();
  assert.equal(await button('Waiting for mic…').locator('.loading-dots').count(), 1);
  assert.equal(await page.getByRole('timer').count(), 0);
  await page.clock.fastForward(30001);
  await page.getByText(/Microphone didn’t start/).waitFor();
  assert.equal(await input.inputValue(), 'Keep my draft');
  assert.ok(await input.isEnabled());
  await page.evaluate(() => window.finishPermission());
  await page.waitForFunction(() => window.lateTrack?.readyState === 'ended');
  assert.equal(
    await page
      .getByRole('main', { name: 'Homegirl' })
      .getByRole('button', { name: 'Get urgent help' })
      .count(),
    0,
  );
  assert.equal(await button('Get urgent help').count(), 1);
  await click('Get urgent help');
  await page.getByRole('dialog', { name: 'Get urgent help' }).getByRole('alert').waitFor();
  await click('Close');
  await cleared();
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  assert.equal(calls().length, 0);
  await button(begin).waitFor();
  await close();
});

test('review, trim and explicitly send the chosen WAV section with a keyboard', async (t) => {
  const {
    click,
    button,
    page,
    openMic,
    waitForAudio,
    sent,
    stored,
    review,
    cleared,
    close,
    calls,
    text,
  } = await capture(t, { width: 320, height: 690 });
  await openMic();
  assert.equal(sent(), 0);
  await button(begin).press('Space');
  await waitForAudio();
  await page.waitForFunction(
    () => document.querySelector('[role=timer]')?.textContent !== '0:00 / 2:00',
  );
  assert.equal(await page.getByRole('timer').getAttribute('aria-live'), 'off');
  await auditScreen(page, 'light', 'Listening at phone width');
  await button(stop).press('Enter');
  await review();
  await auditScreen(page, 'light', 'Unsent voice review');
  assert.equal(stored(), 0);
  await click('Edit recording');
  const field = page.getByLabel('End (seconds)');
  await field.fill('0.5');
  await page.getByLabel('Start (seconds)').fill('0.1');
  await auditScreen(page, 'light', 'Edit unsent audio');
  const previous = await page.locator('audio').getAttribute('src');
  await click('Keep section');
  await page.getByText(/Trimmed.*WAV/).waitFor();
  await review();
  assert.notEqual(await page.locator('audio').getAttribute('src'), previous);
  assert.equal(sent(), 0);
  const exact = await page.evaluate(() => window.voiceInput.fingerprint);
  assert.equal(exact.bytes, 12844);
  await button('Send recording').press('Enter');
  await page.getByText(text, { exact: true }).waitFor();
  await cleared();
  assert.equal(sent(), 1);
  assert.equal(stored(), 1);
  assert.equal(calls().length, 1);
  const [audio] = calls();
  assert.equal(audio.headers['content-type'], 'audio/wav');
  assert.equal(audio.bytes, exact.bytes);
  assert.equal(audio.digest, exact.digest);
  await close();
});

test('hands-free explicitly starts, pauses and ends with a quiet microphone between turns', async (t) => {
  const { page, button, click, openMic, waitForAudio, review, sent, stored, cleared, close } =
    await capture(t);
  await click('Use evening dark theme');
  await openMic();
  await click('Start hands-free');
  await waitForAudio();
  await auditScreen(page, 'dark', 'Hands-free listening');
  await click('Pause hands-free');
  await review();
  await page.getByText('Hands-free paused').waitFor();
  await click('Discard');
  await cleared();
  assert.ok(await button('Record next turn').isDisabled());
  await click('Resume hands-free');
  await page.getByText(/Hands-free · Microphone off/).waitFor();
  assert.equal(await page.evaluate(() => window.voiceInput.streams.length), 1);
  await click('Record next turn');
  await waitForAudio();
  await click(stop);
  await review();
  await auditScreen(page, 'dark', 'Hands-free review');
  await click('End hands-free');
  await button(begin).waitFor();
  await cleared();
  assert.equal(sent(), 0);
  await button(begin).hover();
  await page.mouse.down();
  await waitForAudio();
  await page.mouse.move(15, 112);
  await page.mouse.up();
  await review();
  await click('Discard and type');
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === 'Your message',
  );
  await cleared();
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  await close();
});
test('route changes, app interruption, pending permission, device revocation and closure never resume or submit', async (t) => {
  const {
    page,
    button,
    click,
    openMic,
    waitForAudio,
    review,
    cleared,
    sent,
    stored,
    permit,
    close,
  } = await capture(t, { width: 768, height: 960 });
  await openMic();
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const capture = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (args) => {
      devices.getUserMedia = capture;
      await new Promise((allow) => (window.allowMicrophone = allow));
      const stream = await capture(args);
      window.delayedTrack = stream.getAudioTracks()[0];
      return stream;
    };
  });
  await click(begin);
  await button('Waiting for mic…').waitFor();
  assert.equal(await button('Waiting for mic…').locator('.loading-dots').count(), 1);
  assert.equal(await page.getByRole('timer').count(), 0);
  await click('Cancel');
  await page.evaluate(() => window.allowMicrophone());
  await page.waitForFunction(() => window.delayedTrack?.readyState === 'ended');
  assert.equal(await page.evaluate(() => window.voiceInput.streams.length), 0);
  for (const event of [
    'devicechange',
    'herspace-interruption',
    'herspace-pause',
    'track-ended',
    'track-mute',
    'help',
  ]) {
    await click(begin);
    await waitForAudio();
    if (event === 'devicechange') {
      await click(stop);
      await review();
    }
    if (event === 'help') {
      await click('Get urgent help');
      await click('Close');
    } else {
      await page.evaluate((key) => {
        if (key === 'devicechange') navigator.mediaDevices.dispatchEvent(new Event(key));
        else if (key.startsWith('track-'))
          window.voiceInput.streams.at(-1).dispatchEvent(new Event(key.slice(6)));
        else window.dispatchEvent(new Event(key));
      }, event);
    }
    await page.getByText(/Recording interrupted and discarded/).waitFor();
    await cleared();
    assert.equal(sent(), 0);
  }
  await click(begin);
  await waitForAudio();
  await click(stop);
  await review();
  await permit(false);
  await page
    .getByText(/Voice is off/)
    .first()
    .waitFor();
  await cleared();
  assert.equal(await button(begin).count(), 0);
  assert.equal(await button('Quick check-in').count(), 1);
  await click('Today');
  assert.equal(await button('Talk to Homegirl').count(), 0);
  await click('Message Homegirl');
  const message = page.getByLabel('Your message', { exact: true });
  await message.fill('What helped last time?');
  await click('Review voice sharing');
  const choices = page.getByRole('dialog', { name: 'Use voice?' });
  await choices.getByText('What Deepgram receives').waitFor();
  await choices.getByRole('button', { name: 'Reauthorize sharing' }).waitFor();
  await click('Close');
  assert.equal(await message.inputValue(), 'What helped last time?');
  await message.fill('');
  assert.equal(sent(), 0);
  assert.equal(await button(begin).count(), 0);
  await permit();
  await button(begin).waitFor();
  assert.equal(await button('Send recording').count(), 0);
  await click(begin);
  await waitForAudio();
  await click('Today');
  await cleared();
  await openMic();
  await cleared();
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  await close();
});

test('denial, unavailable format, recorder failure, empty sound, size ceiling and refused transfer preserve typing', async (t) => {
  const {
    page,
    button,
    click,
    openMic,
    waitForAudio,
    review,
    cleared,
    sent,
    calls,
    stored,
    apply,
    close,
  } = await capture(t, { width: 375, height: 812 });
  await openMic();
  const input = page.getByLabel('Your message');
  await input.fill('Draft to keep');
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const start = devices.getUserMedia;
    devices.getUserMedia = async () => {
      devices.getUserMedia = start;
      throw new DOMException('Denied', 'NotAllowedError');
    };
  });
  await click(begin);
  await page.getByText(/Microphone unavailable/).waitFor();
  await button('Quick check-in').waitFor();
  assert.ok(await input.isEnabled());
  await cleared();
  await page.evaluate(() => {
    const support = MediaRecorder.isTypeSupported;
    window.resetFormat = () => (MediaRecorder.isTypeSupported = support);
    MediaRecorder.isTypeSupported = () => false;
  });
  await click(begin);
  await page.getByText(/No supported recording format/).waitFor();
  await page.evaluate(() => window.resetFormat());
  await cleared();
  await click(begin);
  await waitForAudio();
  await page.evaluate(() => window.voiceInput.recorder.dispatchEvent(new Event('error')));
  await page.getByText(/Recording stopped unexpectedly/).waitFor();
  await cleared();
  await page.evaluate(() => {
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (...args) {
      const result = start.apply(this, args);
      MediaRecorder.prototype.start = start;
      this.ondataavailable = () => {};
      return result;
    };
  });
  await click(begin);
  await waitForAudio();
  await click(stop);
  await page.getByText(/couldn’t hear anything/).waitFor();
  await cleared();
  await click(begin);
  await button(stop).waitFor();
  await page.evaluate(() => {
    const data = new Blob([new ArrayBuffer(10 * 1024 * 1024)], { type: 'audio/webm' });
    window.voiceInput.recorder.dispatchEvent(new BlobEvent('dataavailable', { data }));
  });
  await page.getByText(/too large/).waitFor();
  await cleared();
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  apply({ status: 503, body: {} });
  await click(begin);
  await waitForAudio();
  await click(stop);
  await review();
  await click('Send recording');
  await page.getByText(/recording could not be assessed/).waitFor();
  await cleared();
  assert.equal(calls().length, 1);
  assert.equal(sent(), 1);
  assert.equal(stored(), 0);
  assert.ok(await input.isEnabled());
  assert.equal(await input.inputValue(), 'Draft to keep');
  assert.equal(
    await page.locator('main').getByRole('button', { name: 'Get urgent help' }).count(),
    0,
  );
  assert.equal(await page.getByRole('button', { name: 'Get urgent help' }).count(), 1);
  assert.ok(await page.getByRole('button', { name: 'Get urgent help' }).isEnabled());
  await auditScreen(page, 'light', 'Unassessed audio');
  await close();
});
test('the session cover discards an unsent review before page restoration and fresh authentication', async (t) => {
  const { click, page, button, openMic, waitForAudio, review, cleared, sent, stored, close } =
    await capture(t);
  await openMic();
  await click(begin);
  await waitForAudio();
  await click(stop);
  await review();
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
  );
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-private-cover'));
  await page.getByText(/Recording interrupted and discarded/).waitFor({ state: 'attached' });
  await cleared();
  await Promise.all([
    page.waitForEvent('load'),
    page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
    ),
  ]);
  await button('Quick check-in').waitFor();
  await openMic();
  assert.equal(await page.locator('audio').count(), 0);
  assert.equal(await button('Send recording').count(), 0);
  assert.equal(await button(stop).count(), 0);
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  await close();
});
test('a decoder failure or playback failure drops the unsent clip and no in-flight edit can restore it', async (t) => {
  const { page, click, button, openMic, review, sent, waitForAudio, stored, cleared, close } =
    await capture(t, { width: 844, height: 390 });
  await openMic();
  const once = async () => {
    await click(begin);
    await waitForAudio();
    await click(stop);
    await review();
  };
  await once();
  await page.locator('audio').evaluate((node) => node.dispatchEvent(new Event('error')));
  await page.getByText(/could not play and was discarded/).waitFor();
  await cleared();
  await once();
  await click('Edit recording');
  await page.getByLabel('End (seconds)').fill('0.1');
  await page.getByLabel('Start (seconds)').fill('0.2');
  await click('Keep section');
  await page.getByText('Choose a start before the end of the recording.').waitFor();
  assert.equal(await button('Send recording').count(), 0);
  await page.getByLabel('Start (seconds)').fill('0');
  await page.evaluate(() => {
    const prototype = OfflineAudioContext.prototype;
    const original = prototype.decodeAudioData;
    prototype.decodeAudioData = async function () {
      prototype.decodeAudioData = original;
      throw new DOMException('Cannot decode', 'EncodingError');
    };
  });
  await click('Keep section');
  await page.getByText(/Editing failed.*discarded/).waitFor();
  await cleared();
  await once();
  await click('Edit recording');
  await page.evaluate(() => {
    const prototype = OfflineAudioContext.prototype;
    const original = prototype.decodeAudioData;
    prototype.decodeAudioData = async function (...args) {
      prototype.decodeAudioData = original;
      await new Promise((r) => (window.allowDecode = r));
      const decoded = await original.apply(this, args);
      window.hasDecoded = true;
      return decoded;
    };
  });
  await click('Keep section');
  await page.waitForFunction(() => !!window.allowDecode);
  await click('Discard');
  await page.evaluate(() => window.allowDecode());
  await page.waitForFunction(() => window.hasDecoded);
  await button(begin).waitFor();
  await cleared();
  assert.equal(sent(), 0);
  assert.equal(stored(), 0);
  await close();
});
