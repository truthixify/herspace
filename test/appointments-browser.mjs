import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays } from '../src/domain/dates.ts';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { daily } from './daily-harness.mjs';
import { reviewAccount } from './review-harness.mjs';

test('small-screen appointment, editable suggested question, private preview, move and cancel', async (t) => {
  const { click, page, button, db, setup, close } = await daily(t, undefined, {
    width: 320,
    height: 660,
  });
  const label = (name) => page.getByLabel(name, { exact: true });
  const day = (i) => addDays(setup.date, i);
  await click('Vault');
  await click('Appointments & checklists');
  await click('Plan a visit');
  await label('Visit name').fill('Consultation');
  await label('Visit date').fill(day(3));
  await label('Time (optional)').fill('16:30');
  await label('Remind me to prepare').check();
  await label('Include visit name, date and time in the brief').check();
  await click('Add checklist item');
  await label('Checklist item 1').fill('Review notes');
  await label('Complete item 1').check();
  await page.getByText('Choose a question to edit').click();
  await click('When should we follow up?');
  await label('Question 1').fill('When should we revisit these changes?');
  await auditScreen(page, 'light', 'New private visit');
  await click('Save appointment');
  await button('Preview one-page brief').waitFor();
  assert.ok(await label('Complete item 1').isChecked());
  await click('Preview one-page brief');
  await button('Enlarge PDF').waitFor();
  assert.equal(await page.locator('.visit-page img').evaluate((node) => node.naturalHeight), 1684);
  const view = await page.getByRole('region', { name: 'Accessible text' }).innerText();
  assert.match(view, /When should we revisit these changes/);
  assert.doesNotMatch(view, /Review notes/);
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  await auditScreen(page, 'light', 'PDF and accessible text');
  await click('Enlarge PDF');
  assert.ok(
    await page.locator('.enlarged').evaluate((node) => node.scrollWidth > node.clientWidth),
  );
  await click('Fit to screen');
  await click('Keep privately in Vault');
  await button('Download one-page PDF').waitFor();
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 1);
  await click('Close');
  await click('Appointments & checklists');
  await page.getByRole('button', { name: /Consultation/ }).click();
  await label('Visit date').fill(day(4));
  await label('Reminder date').fill(day(3));
  await click('Save changes');
  await button('Preview one-page brief').waitFor();
  assert.equal(db.prepare('SELECT outdated FROM brief_files').get().outdated, 1);
  await click('Cancel appointment');
  await click('Confirm cancellation');
  await page.getByText(/Consultation · .*Cancelled/).waitFor();
  await click('Close');
  await close();
});
test('dark standalone preview includes exactly one confirmed report field and no other results', async (t) => {
  const { click, page, button, db, close } = await daily(
    t,
    undefined,
    { width: 768, height: 960 },
    async (x) => {
      const v = await reviewAccount(t, x);
      assert.equal((await v.save(1)).status, 200);
    },
  );
  await click('Use evening dark theme');
  await click('Vault');
  await click('Generate Next OB-GYN Visit Brief');
  await button('Compare latest entries').waitFor();
  const when = page.getByLabel('From', { exact: true });
  await when.fill('2026-12-01');
  await page.getByLabel('Through', { exact: true }).fill('2026-12-30');
  await page.getByLabel(/Ferritin 21.6/).check();
  await click('Write a question');
  await page.getByLabel('Question 1', { exact: true }).fill('Can we review this result?');
  await page.getByText('1 chosen · 1 left out of 2').waitFor();
  await auditScreen(page, 'dark', 'Selected confirmed report fields');
  await click('Preview one-page brief');
  await button('Enlarge PDF').waitFor();
  const text = await page.locator('.brief-text').innerText();
  assert.match(text, /Ferritin 21.6/);
  assert.doesNotMatch(text, /TSH|Hemoglobin|Confidential/);
  await auditScreen(page, 'dark', 'Selected results before saving');
  await click('Change selection');
  await button('Compare latest entries').waitFor();
  assert.ok(await page.getByLabel(/Ferritin 21.6/).isChecked());
  await click('Preview one-page brief');
  await click('Keep privately in Vault');
  await button('Download one-page PDF').waitFor();
  assert.equal(db.prepare('SELECT destination FROM brief_files').get().destination, 'local');
  await close();
});

test('a changed checklist stays open for comparison and a cancelled visit cannot keep an old draft', async (t) => {
  const { page, open, click, button, a, db, close, setup } = await daily(t);
  await click('Vault');
  await click('Appointments & checklists');
  await click('Plan a visit');
  await page.getByLabel('Visit name', { exact: true }).fill('Consultation');
  await page.getByLabel('Visit date').fill(addDays(setup.date, 4));
  await page.getByLabel(/Include visit name/).check();
  await click('Save appointment');
  await button('Preview one-page brief').waitFor();
  const second = await open(a.client('web'));
  await second.click('Vault');
  await second.click('Appointments & checklists');
  await second.page.getByRole('button', { name: /Consultation/ }).click();
  await click('Write a question');
  await page.getByLabel('Question 1', { exact: true }).fill('My draft');
  await second.click('Add checklist item');
  await second.page.getByLabel('Checklist item 1', { exact: true }).fill('Second device');
  await second.click('Save changes');
  await second.button('Preview one-page brief').waitFor();
  await page.getByText('This visit changed elsewhere').waitFor();
  assert.equal(await page.getByLabel('Question 1', { exact: true }).inputValue(), 'My draft');
  await page.getByText('Compare saved notes').click();
  await page.getByText('Second device').waitFor();
  await click('Discard my edits and open latest');
  await click('Preview one-page brief');
  await button('Enlarge PDF').waitFor();
  await second.click('Cancel appointment');
  await second.click('Confirm cancellation');
  await page.getByText('Visit cancelled', { exact: true }).waitFor();
  assert.ok(await button('Keep privately in Vault').isDisabled());
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  await second.close();
  await close();
});
test('a long note keeps every word or the owner chooses to leave it out', async (t) => {
  const { page, click, button, db, close } = await daily(
    t,
    undefined,
    { width: 375, height: 812 },
    async ({ a }) => {
      assert.equal(
        (
          await a.web.captured('logs', {
            free_text: 'Long entry ' + 'keep the entire note. '.repeat(165),
          })
        ).status,
        200,
      );
      assert.equal(
        (await a.web.captured('logs', { free_text: 'Selected short entry' })).status,
        200,
      );
    },
  );
  await click('Vault');
  await click('Generate Next OB-GYN Visit Brief');
  const long = page.getByLabel(/Long entry/),
    short = page.getByLabel(/Selected short entry/);
  await long.check();
  await short.check();
  await click('Preview one-page brief');
  await page
    .getByRole('alert')
    .filter({ hasText: /one page/ })
    .waitFor();
  assert.ok(await long.isChecked());
  assert.ok(await short.isChecked());
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  await long.uncheck();
  await click('Preview one-page brief');
  await button('Enlarge PDF').waitFor();
  const full = await page.locator('.brief-text').innerText();
  assert.match(full, /Selected short entry/);
  assert.doesNotMatch(full, /Long entry/);
  await close();
});
