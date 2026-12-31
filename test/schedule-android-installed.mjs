import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { heavySchedule } from './schedule-install-harness.mjs';

const command = promisify(execFile);
const target = 'xyz.herspace.app.development';

test('Android snooze and completion retire separate local alerts and refill the schedule', async (t) => {
  const { ANDROID_SERIAL: serial, ANDROID_TEST_AVD: expected } = process.env;
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a dedicated emulator.');
  assert.match(expected ?? '', /^[A-Za-z0-9_.-]+$/, 'Name the dedicated test AVD.');
  const adb = async (...args) =>
    (await command('adb', ['-s', serial, ...args], { timeout: 235000 })).stdout.trim();
  assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1');
  assert.equal((await adb('emu', 'avd', 'name')).split(/\r?\n/)[0], expected);
  const runner = target + '.test/androidx.test.runner.AndroidJUnitRunner';
  assert.ok(
    (await adb('shell', 'pm', 'list', 'instrumentation')).includes(
      runner + ' (target=' + target + ')',
    ),
  );
  assert.doesNotMatch(await adb('reverse', '--list'), /\btcp:8096\b/);
  const { sample, close } = await heavySchedule(8096, undefined, true);
  t.after(close);
  await adb('reverse', '--no-rebind', 'tcp:8096', 'tcp:8096');
  t.after(() => adb('reverse', '--remove', 'tcp:8096'));
  const report = await adb(
    'shell',
    'am',
    'instrument',
    '-w',
    '-r',
    '-e',
    'class',
    'xyz.herspace.app.ReminderActionsTest',
    runner,
  );
  const observed = report
    .split(/\r?\n/)
    .map((s) => s.replace(/^INSTRUMENTATION_STATUS: stream=/, ''))
    .filter((s) => s.startsWith('HerSpace reminders '));
  t.diagnostic(observed.join(', '));
  t.diagnostic('Applied counts ' + sample.map((s) => s.pending.length).join(', '));
  t.diagnostic('Snoozed registrations ' + sample.map((s) => s.snoozed).join(', '));
  const early = sample.filter((s) => s.earlyWithdrawal);
  t.diagnostic('Applied snapshots with early withdrawal ' + early.length);
  assert.equal(early.length, 0);
  const problem = report
    .split(/\r?\n/)
    .find((s) => s.includes('java.lang.IllegalStateException: Unavailable: '));
  assert.ok(
    /^OK \(1 test\)$/m.test(report) && !report.includes('FAILURES!!!'),
    problem ?? 'Instrumented device check failed.',
  );
  assert.deepEqual(
    observed.filter((line) => line.startsWith('HerSpace reminders visible ')),
    [2, 1, 0].map((count) => 'HerSpace reminders visible ' + count),
  );
  assert.ok(observed.includes('HerSpace reminders registered 0 stored 0'));
  assert.ok(sample.some((s) => s.near.length === 2 && s.snoozed === 2));
  const renewed = sample.filter((s) => s.pending.length && !s.near.length).at(-1);
  assert.equal(renewed?.snoozed, 1);
  assert.equal(renewed.pending.length, 60);
  assert.deepEqual(new Set(renewed.pending), new Set(renewed.expected));
  assert.equal(sample.at(-1).pending.length, 0);
});
