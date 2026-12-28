import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily } from './daily-harness.mjs';
import { boxAccount } from './box-harness.mjs';
import { destination } from './pair-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

async function setup(t, viewport) {
  const d = await daily(t, undefined, viewport, async (context) => {
    const box = await boxAccount(t, context);
    await box.choose();
    const v = await destination(t, box);
    const saved = await v.keep();
    return { v, saved };
  });
  const choose = () => d.page.getByRole('button', { name: /Visit Brief .*\.pdf/ }).click();
  return { ...d, ...d.prepared, choose };
}
test('approval at 320px is cancellable and a retry names only versions verified independently', async (t) => {
  const { click, page, button, close, v, choose, saved } = await setup(t, {
    width: 320,
    height: 710,
  });
  v.configure({ rejectMarkdown: true });
  await click('Vault');
  await choose();
  await page.getByRole('dialog').getByRole('button', { name: 'Save to Box', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/Box account .* · Folder 23/).waitFor();
  assert.ok((await dialog.innerText()).includes(saved.record.filename));
  await auditScreen(page, 'light', 'Box pair confirmation');
  const confirm = button('Confirm Box delivery');
  await confirm.focus();
  await page.keyboard.press('Tab');
  assert.ok(await button('Cancel').evaluate((node) => node === document.activeElement));
  await page.keyboard.press('Enter');
  await confirm.waitFor({ state: 'hidden' });
  assert.equal(v.writes().length, 0);
  await page.getByRole('dialog').getByRole('button', { name: 'Save to Box', exact: true }).click();
  await click('Confirm Box delivery');
  await dialog.getByText(/Only one file has been verified/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /PDF and Markdown saved in Box/);
  await dialog.getByText('Delivery details').click();
  await dialog.getByText('File 301 · Version 3011').waitFor();
  await dialog.getByText('Markdown · Unconfirmed').waitFor();
  await dialog
    .getByRole('alert')
    .filter({ hasText: /Verify both files/ })
    .waitFor();
  await auditScreen(page, 'light', 'Interrupted Box delivery');
  await click('Close');
  await choose();
  await button('Check and retry Box delivery').waitFor();
  v.configure();
  await click('Check and retry Box delivery');
  await click('Confirm Box delivery');
  await dialog.getByText(/PDF and Markdown saved in Box/).waitFor();
  await dialog.getByText('Delivery details').click();
  await dialog.getByText('File 302 · Version 3021').waitFor();
  assert.equal(await dialog.getByText(/Last verified/).count(), 2);
  assert.deepEqual(
    v.writes().map((r) => r.attributes.name.split('.').at(-1)),
    ['pdf', 'md', 'md'],
  );
  await auditScreen(page, 'light', 'Box versions');
  await close();
});
test('sharing withdrawn on another device closes approval and leaves a readable local file', async (t) => {
  const { click, page, button, close, v, choose } = await setup(t, { width: 768, height: 920 });
  await click('Use evening dark theme');
  await click('Vault');
  await choose();
  await page.getByRole('dialog').getByRole('button', { name: 'Save to Box', exact: true }).click();
  await button('Confirm Box delivery').waitFor();
  assert.equal((await v.p.decide(v.consent, false)).status, 200);
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/Box sharing is off/).waitFor();
  assert.equal(await button('Confirm Box delivery').count(), 0);
  assert.ok(await button('Download one-page PDF').isVisible());
  await auditScreen(page, 'dark', 'Private copy after withdrawal');
  assert.equal(v.writes().length, 0);
  await close();
});
test('a missing confirmation response reopens server proofs before reporting both files saved', async (t) => {
  const { click, page, close, v, choose, s } = await setup(t, { width: 390, height: 811 });
  await click('Vault');
  await choose();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Save to Box', exact: true }).click();
  let lost = false,
    read = false;
  s.effects.intercept = async (response, url) => {
    if (!lost && url.pathname === '/api/vault/visit-brief') {
      assert.equal(response.status, 200);
      lost = true;
      await response.body.cancel();
      throw new Error('Confirmation unavailable');
    }
    if (lost && url.pathname === '/api/vault/records' && url.searchParams.get('includePdf') === '1')
      read = true;
    return response;
  };
  await click('Confirm Box delivery');
  await dialog.getByText(/PDF and Markdown saved in Box/).waitFor();
  assert.ok(lost && read);
  await dialog.getByText('Delivery details').click();
  await dialog.getByText('File 302 · Version 3021').waitFor();
  assert.equal(await dialog.getByRole('alert').count(), 0);
  assert.equal(
    await dialog.getByRole('button', { name: 'Check and retry Box delivery' }).count(),
    0,
  );
  assert.equal(v.writes().length, 2);
  await close();
});
