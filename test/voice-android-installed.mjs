import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { androidJourney } from './android-journey-harness.mjs';
import { withJournal } from './installed-brief-harness.mjs';

async function silentDevice(t) {
  const { directory, exercise, adb } = await androidJourney(t);
  const processes = execFileSync('ps', ['-A', '-o', 'command='], { encoding: 'utf8' });
  const args = processes
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(
      (command) =>
        /\/qemu-system-[\w-]+$/.test(command[0]) &&
        command[command.indexOf('-avd') + 1] === process.env.ANDROID_TEST_AVD &&
        command[command.indexOf('-port') + 1] === process.env.ANDROID_SERIAL.slice(9),
    );
  assert.ok(
    args?.includes('-no-audio') && args.includes('-read-only'),
    'Use an isolated read-only emulator with host audio disabled.',
  );
  return { directory, exercise, adb };
}

async function checkRecording(t, method) {
  const { directory, exercise, adb } = await silentDevice(t);
  const app = 'xyz.herspace.app.development';
  const permission = 'android.permission.RECORD_AUDIO';
  const status = async () =>
    (await adb('shell', 'dumpsys', 'package', app))
      .split('\n')
      .find((line) => line.includes(permission + ': granted='));
  const before = await status();
  assert.ok(
    before?.includes('granted=false') &&
      !/USER_SET|USER_FIXED|POLICY_FIXED|SYSTEM_FIXED/.test(before),
    'Use a fresh test microphone permission on this emulator.',
  );
  t.after(async () => {
    if ((await status()).includes('granted=true'))
      await adb('shell', 'pm', 'revoke', app, permission);
    for (const flag of ['user-set', 'user-fixed'])
      await adb('shell', 'pm', 'clear-permission-flags', app, permission, flag);
    assert.match(await status(), /granted=false/);
  });
  let submissions = 0;
  await exercise('VoiceJourneyTest#' + method, {
    observe(method, url) {
      if (method === 'POST' && url.startsWith('/api/companion/')) submissions++;
    },
  });
  assert.equal(submissions, 0);
  withJournal(directory, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get().n, 0);
  });
  t.diagnostic('Zero submissions and zero saved conversations. Host audio disabled.');
}

test('Android asks for microphone access, reviews and discards PCM across interruptions without sending', async (t) => {
  await checkRecording(t, 'recordWithoutSending');
});

test('Android stops after two real minutes for unsent review and releases the microphone', async (t) => {
  await checkRecording(t, 'recordForLimit');
});

test('Android plays a local test sentence from memory through the installed bridge and interrupts on focus loss', async (t) => {
  const { directory, exercise, adb } = await silentDevice(t);
  const speech = 'reply-' + randomUUID() + '.mp3';
  const input = join(directory, 'isolated.aiff');
  const output = join(directory, speech);
  execFileSync('say', [
    '-o',
    input,
    'This sentence is for checking playback. The recording ends here.',
  ]);
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    input,
    '-ar',
    '22050',
    '-ac',
    '1',
    '-b:a',
    '64k',
    output,
  ]);
  const remote = '/data/local/tmp/' + speech;
  await adb('shell', 'test', '!', '-e', remote);
  t.after(() => adb('shell', 'rm', '-f', remote));
  await adb('push', output, remote);
  await exercise('ReplyJourneyTest#listenAndInterrupt', { speech });
  t.diagnostic(
    'Native player reported playback time and completion, replay interrupted by a separate audio focus request. No physical output assessed.',
  );
});
