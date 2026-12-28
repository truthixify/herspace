import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { daily } from './daily-harness.mjs';
import { reviewAccount } from './review-harness.mjs';

const openRecord = async (page) => {
  await page.getByRole('button', { name: /private-panel\.pdf/ }).click();
  await page.getByText('Review extracted results', { exact: true }).waitFor();
};
async function choose(page) {
  await page.getByLabel('Decision for Ferritin').selectOption('amend');
  await page.getByLabel('Value', { exact: true }).fill('21.6');
  await page.getByLabel('Report flag').selectOption('info');
  await page.getByLabel('Decision for Hemoglobin').selectOption('exclude');
  await page.getByLabel('Decision for TSH').selectOption('confirm');
}
test('a narrow review shows page, unit and flags, requires a deliberate sharing choice and retains correction and exclusion', async (t) => {
  const {
    click,
    button,
    page,
    close,
    prepared: vault,
  } = await daily(t, undefined, { width: 320, height: 660 }, async (x) => {
    const box = await reviewAccount(t, x);
    for (const key of ['model', 'memory', 'document-memory', 'document-model'])
      await box.approve(key);
    return box;
  });
  await click('Vault');
  await openRecord(page);
  await page.getByText(/Extraction 1 · Revision 1/).waitFor();
  await page.getByText(/Page 2 · Line 1/).waitFor();
  await page.getByText(/Report flag · High/).waitFor();
  await page.getByText(/Compared with the printed range 0.4–4.0/).waitFor();
  await choose(page);
  await auditScreen(page, 'light', 'Review corrected values');
  assert.ok(!(await page.getByLabel(/Send these reviewed results/).isChecked()));
  assert.ok(!(await page.getByLabel(/Allow OpenAI/).isChecked()));
  await page.getByLabel(/Send these reviewed results/).check();
  await page.getByLabel(/Allow OpenAI/).check();
  await click('Save review');
  await button('Edit choices').waitFor();
  const preview = page.locator('.review-transfer');
  const words = await preview.innerText();
  assert.match(words, /Ferritin · 21.6 ng\/mL/);
  assert.match(words, /TSH · 1.29 mIU\/L/);
  assert.doesNotMatch(words, /Hemoglobin|19.20|8.28/);
  assert.deepEqual(vault.outgoing(), []);
  await auditScreen(page, 'light', 'Review sharing');
  await click('Edit choices');
  assert.deepEqual(vault.outgoing(), []);
  await click('Save review');
  await click('Confirm sharing and save');
  await page.getByText(/Review saved. 2 results included/).waitFor();
  await vault.untilRequest((r) => r.path.endsWith('/documents/upsert'));
  assert.equal(vault.copies().length, 1);
  assert.equal(vault.prompts().length, 0);
  await click('Close');
  await openRecord(page);
  await page.getByText('Previously excluded', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Value', { exact: true }).inputValue(), '21.6');
  assert.equal(await page.getByLabel('Decision for TSH').inputValue(), 'confirm');
  await click('Close');
  await close();
});
test('a concurrently changed review can be reloaded without overwriting accepted results, with both document permissions off', async (t) => {
  const {
    click,
    button,
    page,
    close,
    prepared: vault,
  } = await daily(t, undefined, { width: 390, height: 844 }, (x) => reviewAccount(t, x));
  await click('Use evening dark theme');
  await click('Vault');
  await openRecord(page);
  assert.equal(await page.getByLabel(/Send these reviewed results/).count(), 0);
  await page.getByLabel('Decision for TSH').selectOption('exclude');
  assert.equal((await vault.save(1, {}, vault.a.client('ios'))).status, 200);
  await button('Reload report').waitFor();
  assert.ok(await button('Save review').isDisabled());
  await click('Reload report');
  await page.getByText('Previously corrected', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Decision for TSH').inputValue(), 'confirm');
  await auditScreen(page, 'dark', 'Review after conflict');
  assert.deepEqual(vault.outgoing(), []);
  await close();
});
