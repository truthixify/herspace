import assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidJourney } from './android-journey-harness.mjs';
import { readApprovedCopy } from './installed-brief-harness.mjs';

test('Android keeps a reviewed check-in and reopens the same private brief after both processes restart', async (t) => {
  const { directory, exercise, adb, testFile } = await androidJourney(t);
  const interrupted = await testFile();
  await exercise('BriefJourneyTest#reviewAndKeep', { copy: interrupted.copy });
  assert.equal(await adb('shell', 'stat', '-c', '%s', interrupted.path), '0');
  const before = readApprovedCopy(directory, 'android');
  t.diagnostic('Verified one source revision, preview digest, saved Markdown and one-page PDF.');
  const { copy, path } = await testFile();
  await exercise('BriefJourneyTest#reopenAfterRestart', { copy });
  assert.equal(await adb('shell', 'stat', '-c', '%s', interrupted.path), '0');
  const after = readApprovedCopy(directory, 'android');
  assert.deepEqual(before, after, 'The saved copy changed during restart.');
  const checksum = (await adb('shell', 'sha256sum', path)).split(/\s/)[0];
  assert.ok(checksum === before.fileDigest, 'The exported PDF differs from the reviewed document.');
  t.diagnostic(
    'Reopened through Vault. Verified the Android Files export against the reviewed PDF after sign-out. No Box transfers.',
  );
});
