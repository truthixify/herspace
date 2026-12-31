import assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidJourney } from './android-journey-harness.mjs';
import { withJournal } from './installed-brief-harness.mjs';

for (const mode of ['yes', 'no']) {
  test(`Android follows the system from a ${mode === 'yes' ? 'dark' : 'light'} launch through urgent help and a check-in`, async (t) => {
    const { directory, exercise, adb } = await androidJourney(t);
    const night = () => adb('shell', 'cmd', 'uimode', 'night');
    const original = await night();
    assert.match(original, /^Night mode: (yes|no)$/);
    try {
      await adb('shell', 'cmd', 'uimode', 'night', mode);
      const receipts = await exercise('TypeChangeTest#followSystemAppearance', {
        appearanceCheck: true,
      });
      assert.equal(receipts.size, 0);
      assert.equal(await night(), 'Night mode: ' + mode);
      const covered = await exercise('TypeChangeTest#privateAppearanceOnReturn', {
        appearanceCheck: true,
      });
      assert.equal(covered.size, 0);
      assert.equal(await night(), 'Night mode: ' + mode);
      const restored = await exercise('TypeChangeTest#todayAfterRelaunch', {
        appearanceCheck: true,
      });
      assert.equal(restored.size, 0);
      assert.equal(await night(), 'Night mode: ' + mode);
      withJournal(directory, (db) =>
        assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, 0),
      );
    } finally {
      if ((await night()) !== original)
        await adb('shell', 'cmd', 'uimode', 'night', original.split(' ').at(-1));
    }
  });
}

test('Android keeps the open form while system type changes and submits no answers on discard', async (t) => {
  const { directory, exercise, adb } = await androidJourney(t);
  const scale = () => adb('shell', 'settings', 'get', 'system', 'font_scale');
  const original = await scale();
  assert.ok(
    ['null', '1', '1.0'].includes(original),
    'Use the default font on the dedicated emulator.',
  );
  try {
    const receipts = await exercise('TypeChangeTest#resizeOpenCheckIn', { fontCheck: true });
    assert.equal(receipts.size, 0);
    withJournal(directory, (db) =>
      assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, 0),
    );
    assert.equal(await scale(), original);
  } finally {
    if ((await scale()) !== original) {
      if (original === 'null') await adb('shell', 'settings', 'delete', 'system', 'font_scale');
      else await adb('shell', 'settings', 'put', 'system', 'font_scale', original);
    }
  }
});
