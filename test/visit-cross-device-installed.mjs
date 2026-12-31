import assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidJourney } from './android-journey-harness.mjs';
import { appleBriefSimulator, readApprovedCopy, withJournal } from './installed-brief-harness.mjs';

test('an Apple correction withdraws an open Android file confirmation without replacing the approved page', async (t) => {
  const apple = appleBriefSimulator();
  const { directory, exercise, adb, testFile } = await androidJourney(t);
  const first = await testFile();
  await exercise('BriefJourneyTest#reviewAndKeep', { copy: first.copy });
  const before = readApprovedCopy(directory, 'android');
  const second = await testFile();
  await exercise('BriefJourneyTest#reopenDuringEdit', {
    copy: second.copy,
    peer: () => apple.exercise('testCorrectCheckInFromAnotherDevice'),
  });
  for (const { path } of [first, second]) {
    assert.equal(await adb('shell', 'stat', '-c', '%s', path), '0');
  }
  const after = readApprovedCopy(directory, 'android', { corrected: true });
  assert.deepEqual(after, before);
  t.diagnostic(
    'Both devices read the original page. One correction invalidated both views. No file was written.',
  );
  await exercise('BriefJourneyTest#observeSourceRemoval', {
    peer: () => apple.exercise('testRemoveCorrectedCheckInFromAnotherDevice'),
  });
  withJournal(directory, (db) => {
    for (const table of [
      'daily_logs',
      'brief_sources',
      'brief_selections',
      'entry_versions',
      'box_brief_parts',
    ]) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0, table);
    }
    const file = db.prepare('SELECT pdf, outdated FROM brief_files').get();
    assert.equal(file.pdf, null);
    assert.equal(file.outdated, 1);
    assert.equal(
      db.prepare("SELECT revision FROM entry_sources WHERE kind='report'").get().revision,
      2,
    );
    assert.equal(
      db.prepare('SELECT extracted_text FROM medical_records').get().extracted_text,
      'A source was removed. Prepare a new brief.',
    );
  });
  t.diagnostic(
    'Removed the isolated entry from Apple. Android cleared the open text. The previous PDF and history were erased.',
  );
});
