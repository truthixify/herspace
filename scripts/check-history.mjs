import assert from 'node:assert/strict';
import { accountPage, withAccountService } from './check-access.mjs';

const now = new Date('2026-12-28T12:00:00Z');
const runAt = async (browser, base, theme) => {
  const client = await accountPage(browser, base, theme, 375, 'UTC');
  await client.page.clock.setFixedTime(now);
  return client;
};
async function brief(c, text) {
  await c.click('Generate Next OB-GYN Visit Brief');
  const dialog = c.page.getByRole('dialog', { name: 'Visit brief' });
  await dialog.getByText(text).first().waitFor();
  await c.click('Close');
}
async function editPeriod(c, date) {
  await c.click('History');
  await c.page.locator('dialog .rights-menu button', { hasText: 'Period ·' }).first().click();
  await c.click('Edit entry');
  await c.page.getByLabel('First day', { exact: true }).fill(date);
  await c.click('Review changes');
  await c.button('Save correction').waitFor();
}
async function readState(c) {
  return c.page.evaluate(async () => {
    const r = await fetch('/api/state');
    if (!r.ok) throw new Error('State unavailable');
    return r.json();
  });
}
async function timeline(c, second, directory, theme) {
  const { page, click, button, visible, capture } = c;
  await c.pair('Garden phone');
  await page.locator('.cycle-ring').click();
  await page.getByLabel('First day').fill('2026-12-14');
  const flow = page.getByRole('combobox', { name: 'Flow', exact: true });
  assert.equal(await flow.inputValue(), '');
  await flow.selectOption('medium');
  await click('Save period');
  await visible('Day 15');
  await click('Quick check-in');
  await page.getByLabel('Check-in date').fill('2026-12-21');
  await page.getByText('Cravings', { exact: true }).click();
  await page.getByLabel('Notes', { exact: true }).fill('Fictional backdated note');
  await click('Save check-in');
  await click('Done');
  await button('History').focus();
  await page.keyboard.press('Enter');
  await click('Calendar');
  await capture(directory, 'calendar-' + theme);
  await button('Dec 21, 2026 · 1 entry').tap();
  await page.locator('dialog .rights-menu button', { hasText: 'Fictional backdated note' }).click();
  await visible('cravings');
  await page
    .getByRole('dialog', { name: 'History' })
    .getByRole('button', { name: 'Get urgent help' })
    .click();
  await page.locator('.urgent').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: 'History' }).waitFor();
  await click('Edit entry');
  await page.getByLabel('Hours of sleep').fill('7.5');
  await page.getByLabel('Energy out of 5').fill('4');
  await click('Review changes');
  await click('Save correction');
  await visible('7.5 h');
  await visible('4/5');
  await click('Close');
  await click('Vault');
  await brief(c, /2027-01-11/);
  await click('Today');
  await second.click('Reconnect my account');
  await second.verify('Second phone');
  await second.visible('Garden phone');
  await second.click('Close');
  await editPeriod(second, '2026-12-12');
  await editPeriod(c, '2026-12-16');
  await click('Save correction');
  await visible('Correction saved. Now on estimated day 13.');
  await page
    .getByText(/brief is out of date/)
    .first()
    .waitFor();
  await capture(directory, 'corrected-' + theme);
  await second.click('Save correction');
  await second.page.getByText(/This entry changed while/).waitFor();
  await second.visible('Dec 16, 2026');
  assert.equal(
    await second.page.getByLabel('First day', { exact: true }).inputValue(),
    '2026-12-12',
  );
  await second.capture(directory, 'conflict-' + theme);
  await second.click('Use saved version');
  await second.click('Close');
  await second.visible('Day 13');
  await click('Close');
  await visible('Day 13');
  await click('Vault');
  await brief(c, /2027-01-13/);
  console.log(
    'Passed backdating, calendar, corrections, brief revision and conflicting edits · ' + theme,
  );
}
async function transitions(c, second, directory, theme) {
  const { page, click, button, visible, capture } = c;
  const tracking = page.locator('.tracking');
  async function change(label, save = 'Save changes', prepare) {
    await click(label);
    if (prepare) await prepare();
    const response = page.waitForResponse(
      (r) => r.url().includes('/api/pregnancies') && r.request().method() !== 'GET',
    );
    await click(save);
    const result = await response;
    assert.equal(result.status(), 200, await result.statusText());
    await page.locator('dialog').waitFor({ state: 'detached' });
    return result.json();
  }
  await second.click('Quick check-in');
  await second.page.getByLabel('Notes', { exact: true }).fill('Fictional draft in cycle mode');
  const first = await change('Start pregnancy tracking', 'Start this timeline');
  await second.visible('This draft started in a different timeline. It hasn’t been saved.');
  const posted = second.paths.filter((p) => p === 'logs').length;
  await second.click('Save check-in');
  assert.equal(second.paths.filter((p) => p === 'logs').length, posted);
  await second.click('Close');
  assert.equal(first.trackingStatus, 'undated');
  assert.equal(first.pregnancy, null);
  await visible('Add dates whenever you’re ready.');
  await change('Update dates', 'Save changes', async () =>
    page.getByLabel('Due date, if known').fill('2026-10-30'),
  );
  await visible('Review your dates or choose how you’d like to track.');
  await capture(directory, 'beyond-range-' + theme);
  assert.equal(await button('Log a movement').count(), 0);
  const dated = await change('Update dates', 'Save changes', async () =>
    page.getByLabel('Due date, if known').fill('2027-05-30'),
  );
  assert.equal(dated.episodeId, first.episodeId);
  await second.page.locator('.ring-number', { hasText: /Week/ }).waitFor();
  for (const n of [1, 2]) {
    await click('Log a movement');
    await visible(n === 1 ? '1 movement today' : '2 movements today');
  }
  await brief(c, /Recorded movements: 2/);
  await click('Today');
  await click('History');
  await page.getByLabel('Entry type').selectOption('movement');
  await page.locator('dialog .rights-menu button', { hasText: 'Movement ·' }).first().click();
  await click('Remove entry');
  await click('Confirm entry removal');
  await visible('Entry removed.');
  await click('Done');
  await visible('1 movement reported today');
  await click('Close');
  await click('Vault');
  await visible('1 movement today');
  await brief(c, /Recorded movements: 1/);
  const enabled = await change('Reminder choices', 'Save changes', async () => {
    await page.getByLabel('Allow reminders').check();
    await page.getByLabel('Include prenatal').check();
  });
  assert.ok(enabled.reminderSchedule.items.some((x) => x.kind === 'prenatal_vitamin'));
  const sync = second.page.waitForResponse(
    async (r) =>
      r.url().endsWith('/api/state') &&
      r.status() === 200 &&
      (await r.json()).trackingStatus === 'paused',
  );
  const paused = await change('Pause updates', 'Confirm pause');
  const remote = await (await sync).json();
  assert.equal(remote.reminderSchedule.revision, paused.reminderSchedule.revision);
  assert.deepEqual(remote.reminderSchedule.items, []);
  assert.ok(
    remote.care.length > 0 &&
      remote.care.every((a) => a.pregnancySafe && a.trimestersAllowed.length === 3),
  );
  assert.equal(remote.episode.outcome, null);
  assert.deepEqual(remote.suggestions, []);
  assert.equal(await tracking.getByText(/Week /).count(), 0);
  await second.page.locator('.ring-phase', { hasText: 'Updates paused' }).waitFor();
  await capture(directory, 'paused-' + theme);
  const resumed = await change('Resume updates');
  assert.equal(resumed.remindersEnabled, false);
  const stopped = await change('Stop tracking', 'End this timeline');
  assert.equal(stopped.episode.outcome, null);
  assert.equal(stopped.trackingStatus, 'quiet');
  assert.equal(stopped.cycle, null);
  assert.equal(stopped.remindersEnabled, false);
  const recovery = await change('Choose support', 'Save changes', async () =>
    page.getByLabel(/What would feel/).selectOption('recovery'),
  );
  assert.equal(recovery.trackingStatus, 'recovery');
  assert.equal(recovery.cycle, null);
  assert.equal(recovery.remindersEnabled, false);
  const cycle = await change('Return to cycle tracking', 'Enable cycle estimates');
  assert.equal(cycle.trackingStatus, 'cycle');
  assert.equal(cycle.cycle, null);
  const next = await change('Start pregnancy tracking', 'Start this timeline');
  assert.notEqual(next.episodeId, first.episodeId);
  assert.equal(next.kicksToday, 0);
  const loss = await change('Stop tracking', 'End this timeline', async () =>
    page.getByLabel(/What happened/).selectOption('loss'),
  );
  assert.equal(loss.episode.outcome, 'loss');
  assert.equal(loss.trackingStatus, 'quiet');
  await change('Start pregnancy tracking', 'Start this timeline');
  const birth = await change('Stop tracking', 'End this timeline', async () => {
    await page.getByLabel(/What happened/).selectOption('birth');
    await page.getByLabel(/End date, if/).fill('2026-12-22');
    await page.getByLabel(/What would feel/).selectOption('postpartum');
  });
  assert.equal(birth.episode.support, 'postpartum');
  assert.equal(birth.currentOrRecentPregnancy, true);
  await click('Today');
  await click('History');
  await page.getByRole('combobox', { name: 'Timeline', exact: true }).selectOption(first.episodeId);
  await page.getByLabel('Entry type').selectOption('movement');
  await page.locator('dialog .rights-menu button', { hasText: 'Movement ·' }).waitFor();
  assert.equal(await page.locator('dialog .rights-menu button').count(), 1);
  await click('Close');
  await click('Quick check-in');
  assert.equal(await page.getByText('Reduced fetal movement', { exact: true }).count(), 0);
  await visible('Vision changes');
  await page.getByLabel('Notes', { exact: true }).fill('My vision changed');
  await click('Save check-in');
  await page.locator('dialog .urgent').waitFor();
  await click('Done');
  await page.locator('.priority-care .urgent').waitFor();
  assert.equal((await readState(c)).conversations.at(-1).safety_level, 'urgent');
  console.log(
    'Passed undated pregnancy, 59 days beyond due date, movement correction, two-device pause, quiet, recovery and recent-birth alert · ' +
      theme,
  );
}
export async function checkHistory(browser, directory) {
  for (const theme of ['light', 'dark']) {
    await withAccountService(
      directory,
      'history-' + theme,
      async (base) => {
        const c = await runAt(browser, base, theme);
        const second = await runAt(browser, base, theme);
        try {
          await timeline(c, second, directory, theme);
          await transitions(c, second, directory, theme);
        } catch (e) {
          for (const help of [c, second]) {
            console.error((await help.page.locator('body').innerText()).slice(-650));
          }
          throw e;
        } finally {
          await c.close();
          await second.close();
        }
      },
      { clock: () => now },
    );
  }
}
