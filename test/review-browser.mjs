import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractText } from 'unpdf';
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
const prepare = 'Choose results for a visit brief';
test('an overlapping numeric correction stays in the form until fixed and preserves exact precision', async (t) => {
  const {
    click,
    page,
    close,
    prepared: vault,
  } = await daily(t, undefined, { width: 375, height: 752 }, (x) => reviewAccount(t, x));
  await click('Vault');
  await openRecord(page);
  await choose(page);
  let sent = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/review')) sent++;
  });
  const value = page.getByLabel('Value', { exact: true });
  await value.fill('21.619.2');
  await page
    .getByRole('alert')
    .filter({ hasText: /one number/ })
    .waitFor();
  await click('Save review');
  assert.equal(await value.getAttribute('aria-invalid'), 'true');
  assert.equal(sent, 0);
  assert.equal((await vault.read()).revision, 1);
  const exact = '0.01234567890123456789';
  await value.fill(exact);
  assert.equal(await value.getAttribute('aria-invalid'), 'false');
  await click('Save review');
  await page.getByText(/Review saved. 2 results included/).waitFor();
  assert.equal(sent, 1);
  assert.equal((await vault.read()).decisions[0].result.value, exact);
  await value.fill('1,234');
  await click('Save review');
  await page.getByText(/Review saved. 2 results included/).waitFor();
  assert.equal(sent, 2);
  assert.equal((await vault.read()).decisions[0].result.value, '1,234');
  assert.deepEqual(vault.outgoing(), []);
  await close();
});
test('a saved review opens with only its current results available and none chosen for the brief', async (t) => {
  const {
    page,
    click,
    button,
    db,
    close,
    prepared: vault,
  } = await daily(t, undefined, { width: 375, height: 752 }, (x) => reviewAccount(t, x));
  await click('Vault');
  await openRecord(page);
  await choose(page);
  assert.equal(await button(prepare).count(), 0);
  await click('Save review');
  await page.getByText(/Review saved. 2 results included/).waitFor();
  await button(prepare).waitFor();
  await page.getByLabel('Decision for TSH').selectOption('exclude');
  assert.equal(await button(prepare).count(), 0);
  await click('Close');
  await openRecord(page);
  await click(prepare);
  await page.getByText(/0 chosen/).waitFor();
  assert.equal(await page.getByLabel('Show entries').inputValue(), 'source');
  assert.equal(
    await page.getByLabel('From', { exact: true }).inputValue(),
    vault.record.recorded_date,
  );
  assert.equal(
    await page.getByLabel('Through', { exact: true }).inputValue(),
    vault.record.recorded_date,
  );
  const values = page.getByRole('dialog').locator('.visit-choices');
  assert.equal(await values.getByRole('checkbox').count(), 2);
  assert.doesNotMatch(await values.innerText(), /Hemoglobin|8\.28|19\.2|Confidential/);
  await auditScreen(page, 'light', 'Choose reviewed results');
  await values.getByRole('checkbox', { name: /Ferritin 21\.6/ }).check();
  await page.getByText(/1 chosen/).waitFor();
  const response = page.waitForResponse((r) => r.url().endsWith('/api/vault/visit-brief'));
  await click('Preview one-page brief');
  const preview = await response;
  assert.equal(preview.status(), 200);
  const copy = await preview.json();
  const pdf = await extractText(Uint8Array.from(Buffer.from(copy.pdfBase64, 'base64')), {
    mergePages: true,
  });
  assert.equal(pdf.totalPages, 1);
  const text = await page.getByRole('region', { name: 'Accessible text' }).innerText();
  for (const version of [text, copy.markdown, pdf.text]) {
    assert.match(version, /Ferritin 21\.6 ng\/mL/);
    assert.doesNotMatch(version, /TSH|1\.29|Hemoglobin|8\.28|19\.2|Confidential/);
  }
  await click('Keep privately in Vault');
  await button('Download one-page PDF').waitFor();
  const row = db.prepare('SELECT selection_json FROM brief_selections').get();
  assert.deepEqual(JSON.parse(row.selection_json).selected, [
    { kind: 'report', id: vault.record.id, revision: 2, version: 1, field: 0 },
  ]);
  assert.deepEqual(vault.outgoing(), []);
  await close();
});
test('a changed review never substitutes results while someone chooses them for a brief', async (t) => {
  const {
    page,
    click,
    db,
    prepared: vault,
    close,
  } = await daily(t, undefined, { width: 375, height: 752 }, async (x) => {
    const vault = await reviewAccount(t, x);
    assert.equal((await vault.save(1)).status, 200);
    return vault;
  });
  await click('Vault');
  await openRecord(page);
  await click(prepare);
  await page.getByText(/0 chosen/).waitFor();
  await page.getByRole('checkbox', { name: /Ferritin 21\.6/ }).check();
  assert.equal((await vault.save(2, {}, vault.a.client('ios'))).status, 200);
  await page.getByText(/This review is no longer available/).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: /Ferritin/ }).count(), 0);
  await click('Preview one-page brief');
  await page.getByText(/Review the selections outside this list/).waitFor();
  assert.equal(db.prepare('SELECT count(*) n FROM brief_previews').get().n, 0);
  assert.deepEqual(vault.outgoing(), []);
  await close();
});
test('replacing a review withdraws its open PDF preview and keeps the question draft', async (t) => {
  const {
    page,
    click,
    button,
    db,
    close,
    prepared: vault,
  } = await daily(t, undefined, { width: 390, height: 752 }, async (x) => {
    const vault = await reviewAccount(t, x);
    assert.equal((await vault.save(1)).status, 200);
    return vault;
  });
  await click('Vault');
  await openRecord(page);
  await click(prepare);
  await page.getByRole('checkbox', { name: /Ferritin 21\.6/ }).check();
  await click('Write a question');
  const question = 'What should I ask about this result?';
  await page.getByLabel('Question 1', { exact: true }).fill(question);
  await click('Preview one-page brief');
  await click('View PDF');
  await button('Enlarge PDF').waitFor();
  assert.equal(
    (
      await vault.save(
        2,
        { decisions: [0, 1, 2].map((index) => ({ index, action: 'exclude' })) },
        vault.a.client('ios'),
      )
    ).status,
    200,
  );
  await page
    .getByRole('alert')
    .filter({ hasText: /A reviewed result changed/ })
    .waitFor();
  assert.equal(await button('Keep privately in Vault').count(), 0);
  assert.equal(await page.getByRole('region', { name: 'PDF preview' }).count(), 0);
  assert.equal(await page.getByText(/21\.6/).count(), 0);
  await click('Change selection');
  assert.equal(await page.getByLabel('Question 1', { exact: true }).inputValue(), question);
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  assert.deepEqual(vault.outgoing(), []);
  await close();
});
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
