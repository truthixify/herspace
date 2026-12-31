import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { heavySchedule, verifyRenewal } from './schedule-install-harness.mjs';

test('the installed app reads back sixty pending requests, then renews after cancellation and relaunch', async (t) => {
  assert.match(
    process.env.IOS_SIMULATOR_ID ?? '',
    /^[A-F0-9-]{36}$/i,
    'Set IOS_SIMULATOR_ID to a dedicated test simulator.',
  );
  const { sample, close } = await heavySchedule(8096);
  t.after(close);
  const run = spawn(
    'make',
    [
      'ios-simulator-test',
      'IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/CompanionTests/testPhoneReminders',
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const [exit] = await once(run, 'exit');
  t.diagnostic('Read-back counts ' + sample.map((s) => s.pending.length).join(', '));
  assert.equal(exit, 0);
  verifyRenewal(sample);
  t.diagnostic('Eight registrations replaced, no pending requests after opt-out.');
});

test('an iPhone period hold removes only its delivered alert', async (t) => {
  assert.match(
    process.env.IOS_SIMULATOR_ID ?? '',
    /^[A-F0-9-]{36}$/i,
    'Use a dedicated simulator.',
  );
  const { sample, close } = await heavySchedule(8096, undefined, true);
  t.after(close);
  const run = spawn(
    'make',
    [
      'ios-simulator-test',
      'IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/CompanionTests/testDeliveredPeriodNotice',
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const [exit] = await once(run, 'exit');
  t.diagnostic('Short-term registrations ' + JSON.stringify(sample.map((s) => s.near)));
  t.diagnostic('Read-back counts ' + sample.map((s) => s.pending.length).join(', '));
  assert.equal(exit, 0);
  assert.ok(sample.some((s) => s.near[0] === 'hydration' && s.near[1] === 'period_upcoming'));
  const lastFull = sample.filter((s) => s.pending.length && !s.near.length).at(-1);
  assert.equal(lastFull?.pending.length, 60);
  assert.deepEqual(new Set(lastFull.pending), new Set(lastFull.expected));
  assert.equal(sample.at(-1).pending.length, 0);
});

test('snooze and done each withdraw the selected iPhone notice', async (t) => {
  assert.match(
    process.env.IOS_SIMULATOR_ID ?? '',
    /^[A-F0-9-]{36}$/i,
    'Use a dedicated simulator.',
  );
  const { sample, close } = await heavySchedule(8096, undefined, true);
  t.after(close);
  const run = spawn(
    'make',
    [
      'ios-simulator-test',
      'IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/CompanionTests/testDeliveredReminderActions',
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const [exit] = await once(run, 'exit');
  t.diagnostic('Snoozed registrations ' + sample.map((s) => s.snoozed).join(', '));
  assert.ok(sample.every((s) => s.earlyWithdrawal === 0));
  assert.equal(exit, 0);
  assert.ok(sample.some((s) => s.near.length === 2 && s.snoozed === 2));
  const renewed = sample.filter((s) => s.pending.length && !s.near.length).at(-1);
  assert.equal(renewed?.snoozed, 1);
  assert.deepEqual(new Set(renewed.pending), new Set(renewed.expected));
  assert.equal(sample.at(-1).pending.length, 0);
});
