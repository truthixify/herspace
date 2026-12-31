import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { privateReport } from './installed-report-harness.mjs';
import { androidJourney } from './android-journey-harness.mjs';

test('Android cancels Files, imports one original and uses reviewed results after signing in again', async (t) => {
  const { directory, adb, exercise } = await androidJourney(t);
  const report = 'report-' + randomUUID().replaceAll('-', '').slice(0, 10) + '.pdf';
  const { original, expected, observe, verify } = await privateReport(directory, report);
  const path = '/sdcard/Download/' + report;
  await adb('shell', 'test', '!', '-e', path);
  const source = join(directory, report);
  writeFileSync(source, original, { mode: 0o600, flag: 'wx' });
  await adb('push', source, path);
  t.after(async () => {
    assert.equal((await adb('shell', 'sha256sum', path)).split(' ')[0], expected);
    await adb('shell', 'rm', path);
    await adb('shell', 'test', '!', '-e', path);
    await indexReport();
  });
  function indexReport() {
    return adb(
      'shell',
      'am',
      'broadcast',
      '-a',
      'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
      '-d',
      'file://' + path,
    );
  }
  await indexReport();
  await exercise('ReportJourneyTest#addPrivateReport', { report, observe });
  verify({ importOnly: true });
  await exercise('ReportJourneyTest#reviewSavedReport', { report, observe });
  verify();
});
