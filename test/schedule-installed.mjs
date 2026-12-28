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
