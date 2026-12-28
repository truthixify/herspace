import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { speechService } from './speech-harness.mjs';

test('send real encoded test utterances byte-for-byte to an isolated recognition transport across all capture containers', async (t) => {
  const v = await speechService(t);
  await v.set(0);
  const recordings = ['How do I take a note?', 'Can I see my week?'].map((words, i) => {
    const file = join(v.s.root, 'line-' + i + '.aiff');
    execFileSync('say', ['-o', file, words]);
    return file;
  });
  const expected = [];
  for (const [mime, options] of [
    ['audio/x-m4a', ['-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']],
    ['audio/m4a', ['-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']],
    ['audio/mp4', ['-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']],
    ['audio/webm', ['-c:a', 'libopus', '-f', 'webm']],
    ['audio/wav', ['-c:a', 'pcm_s16le', '-f', 'wav']],
  ]) {
    const digests = new Set();
    for (const file of recordings) {
      const bytes = execFileSync('ffmpeg', [
        '-v',
        'error',
        '-i',
        file,
        '-ar',
        '16000',
        '-ac',
        '1',
        ...options,
        '-',
      ]);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const transfer = await v.request(bytes, mime);
      assert.equal(transfer.status, 200, transfer.body.error);
      expected.push({ digest, mime: mime.includes('m4a') ? 'audio/mp4' : mime });
      digests.add(digest);
    }
    assert.equal(digests.size, 2);
  }
  assert.deepEqual(
    v.calls().map((r) => ({ digest: r.digest, mime: r.headers['content-type'] })),
    expected,
  );
  assert.equal(v.posts().length, 0);
});
