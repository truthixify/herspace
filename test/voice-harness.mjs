import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { daily } from './daily-harness.mjs';
import { withPartners, qualify } from './partner-harness.mjs';
export const begin = 'Hold to talk or tap to record';
export const stop = 'Stop & review';
export async function speechOwner(t, context) {
  const { s, a } = context;
  const partner = await withPartners(s, a);
  assert.equal((await qualify(s, [partner.settings])).issues, 0);
  const permit = async (enabled = true) => {
    const grant = (await partner.decisions()).find((r) => r.purpose === 'voice');
    assert.ok(grant?.approval);
    const result = await partner.decide(grant, enabled);
    assert.equal(result.status, 200, result.body.error);
  };
  await permit();
  const connection = partner.roles.find((r) => r.role === 'deepgram').connection;
  const base = '/v1/gateway/deepgram/' + connection + '/v1/';
  const listen = base + 'listen',
    speak = base + 'speak';
  const text = 'Question ' + randomUUID();
  const results = (transcript = text) => ({
    status: 200,
    body: {
      metadata: { duration: 1 },
      results: { channels: [{ alternatives: [{ confidence: 0.92, transcript }] }] },
    },
  });
  const calls = () => partner.requests().filter((r) => r.path === listen);
  const apply = (receive = results(), read) =>
    partner.write(partner.roles, { [listen]: receive, [speak]: read });
  apply();
  return { partner, calls, permit, text, listen, speak, apply, results };
}
export async function capture(t, viewport) {
  const d = await daily(t, undefined, viewport, (x) => speechOwner(t, x), { isolatedAudio: true });
  const { page, button, click, s, db } = d;
  const stored = () =>
    db.prepare("SELECT COUNT(*) n FROM conversations WHERE input_mode='voice'").get().n;
  const sent = () => s.calls.filter((call) => call === '/api/companion/voice').length;
  await page.evaluate(() => {
    const urls = new Set();
    const create = URL.createObjectURL.bind(URL);
    const release = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (input) => {
      const url = create(input);
      if (input.type?.startsWith('audio/')) {
        urls.add(url);
        window.voiceInput.fingerprint = input.arrayBuffer().then(async (data) => {
          const digest = Array.from(
            new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
            (b) => b.toString(16).padStart(2, '0'),
          ).join('');
          new Uint8Array(data).fill(0);
          return { bytes: data.byteLength, digest };
        });
      }
      return url;
    };
    URL.revokeObjectURL = (url) => {
      urls.delete(url);
      release(url);
    };
    const start = MediaRecorder.prototype.start;
    window.voiceInput = { urls, streams: [] };
    MediaRecorder.prototype.start = function (...args) {
      const track = this.stream.getAudioTracks()[0];
      if (!track.label.toLowerCase().includes('fake'))
        throw new Error('Isolated microphone required');
      window.voiceInput.streams.push(track);
      window.voiceInput.recorder = this;
      window.voiceInput.packets = 0;
      this.addEventListener('dataavailable', (e) => {
        if (e.data.size) window.voiceInput.packets++;
      });
      return start.apply(this, args);
    };
  });
  const cleared = async () => {
    await page.waitForFunction(
      () =>
        !window.voiceInput.urls.size &&
        window.voiceInput.streams.every((track) => track.readyState === 'ended'),
    );
    assert.equal(await page.locator('audio').count(), 0);
    assert.equal(await button('Send recording').count(), 0);
    assert.equal(
      await page.evaluate(async () => await indexedDB.databases().then((rows) => rows.length)),
      0,
    );
    assert.ok(
      await page.evaluate(() =>
        [...Object.values(localStorage), ...Object.values(sessionStorage)].every(
          (text) => !/blob:|audio\/webm|audio\/wav|audio\/mp4|base64,/.test(text),
        ),
      ),
    );
  };
  const waitForAudio = async () => {
    await button(stop).waitFor();
    await page.waitForFunction(() => window.voiceInput.packets > 0);
  };
  const review = async () => {
    await page.getByLabel('Your unsent recording').waitFor();
    assert.ok(
      await page.evaluate(() => window.voiceInput.streams.every((t) => t.readyState === 'ended')),
    );
    assert.equal(await page.evaluate(() => window.voiceInput.urls.size), 1);
  };
  const openMic = async () => {
    await click('Homegirl');
    await button(begin).waitFor();
  };
  return { ...d, ...d.prepared, openMic, cleared, review, waitForAudio, stored, sent };
}
