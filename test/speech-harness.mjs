import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { encodeSelection } from '../www/src/voice/clip.ts';
import { privateServices } from './route-harness.mjs';
import { speechOwner } from './voice-harness.mjs';

export function recorded(level = 0) {
  const data = new Float32Array(16000);
  data[500] = level;
  return Buffer.from(encodeSelection([data], 16000, 0, 1));
}

// A 150 ms deterministic noise burst for testing MPEG transport, no human audio.
export const packet = {
  status: 200,
  headers: { 'content-type': 'audio/mpeg', 'dg-request-id': randomUUID() },
  bytes:
    '//MoxAAMsAKiN0EYABQEqkCsAYSjvEByIHS5+fygIAgCYPg+/wfBwEDn5d/B9/P8/1O+IHflAQgm/gg7+D/+Qe///6yCAHO3//MoxAgO8ALUy4EYAA0VDwdFSK0BxqUFxw5IoLrzaJh9ghPyd912wUT7XYq9DWa6k1CaNWIDiQuQQN/uvqjl+IG26XSW2SLC//MoxAcOMNbaW8MYALEiu0Mgs7WHKoLPtyP0igkbr0SaZakcig3KcYKrIMJCQwDCS6wqlr3guRLavkv3o/+xVYVk28kkbg5o//MoxAkO+Nra+ghGADAwSdJTOOoUDCReGKF0jqemdYoobhV4ZA94kBlhWNJA2Cq3VKSu6ZA2InjwG9DhVtXt1LrtdbbJJIAA//MoxAgO2JMCX0YYAv2Lv6/NJIgTbWM11Ts0yWwzGRCyiHmyoZQSQSA46x00LqXIYoIjAZVZQjUUUpbHm6X98pUCCCBCCCAB//MoxAcOufaxkYIoAFvAg3gR/Ev8BhYYHf9A8Isv/qyugX/+AweD0gef//iRWQREBc3//4dGILFYdEX/9h4NPDpMQU1FMy4x//MoxAcAAANIAcAAADAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
};

export function holdControl(a, partner) {
  const path = a.service.env.HERSPACE_DB_PATH;
  const proceed = () => writeFileSync(path + '.proceed', '', { mode: 0o600 });
  const wait = (key, previous = 0, signal = AbortSignal.timeout(5000)) =>
    new Promise((resolve, reject) => {
      const file = path + '.requests';
      function done() {
        signal.removeEventListener('abort', abort);
        unwatchFile(file, check);
      }
      function abort() {
        done();
        reject(new Error('Expected service request missing.'));
      }
      function check() {
        if (partner.requests().filter((r) => r.path === key).length <= previous) return;
        done();
        resolve();
      }
      signal.addEventListener('abort', abort, { once: true });
      watchFile(file, { interval: 20 }, check);
      check();
    });
  return { proceed, wait };
}

export async function speechService(t) {
  const s = await privateServices(t);
  const a = await s.account();
  assert.equal(
    (
      await a.web.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  const voice = await speechOwner(t, { s, a });
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const second = a.client('web');
  const set = async (value) => {
    const response = await second.send('profile', {
      method: 'PATCH',
      body: { voice_enabled: value },
    });
    assert.equal(response.status, 200, response.body.error);
  };
  const request = async (bytes = recorded(), mime = 'audio/wav', play = true, extras = {}) => {
    const form = new FormData();
    form.set('audio', new Blob([bytes], { type: mime }), 'message');
    if (play) form.set('spoken', '1');
    for (const [key, value] of Object.entries(extras)) form.append(key, value);
    const payload = new Response(form);
    return a.web.send('companion/voice', {
      body: Buffer.from(await payload.arrayBuffer()),
      headers: { 'content-type': payload.headers.get('content-type') },
    });
  };
  const turns = () => db.prepare('SELECT * FROM conversations ORDER BY rowid').all();
  const posts = () => voice.partner.requests().filter((r) => r.path === voice.speak);
  await set(1);
  return { ...voice, db, s, a, request, turns, set, posts, ...holdControl(a, voice.partner) };
}
