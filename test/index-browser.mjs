import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily } from './daily-harness.mjs';
import { attachIndex } from './index-harness.mjs';
import { qualify } from './partner-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('sharing details show separate evidence for the owner without exposing record or index identifiers', async (t) => {
  const {
    page,
    click,
    close,
    prepared: v,
  } = await daily(t, undefined, { width: 320, height: 720 }, async ({ s, a }) => {
    const v = await attachIndex(t, s, a);
    assert.equal((await qualify(s, [v.p.settings])).issues, 0);
    await v.permit();
    return v;
  });
  v.plan({ hidden: true });
  const first = await v.outcome();
  await v.wait(first.id, 'uncertain');
  const show = async () => {
    await click('Account & privacy');
    await click('Sharing choices');
    await page.getByRole('button', { name: /Recall past patterns/ }).click();
    await click('Check latest job');
    const facts = page.locator('.privacy-info.service-facts');
    await facts.getByText('Saved revision', { exact: true }).waitFor();
    await facts.getByText('Provider acknowledgment', { exact: true }).waitFor();
    await facts.getByText('No match recorded', { exact: true }).waitFor();
    const text = await facts.innerText();
    for (const value of [
      v.namespace,
      v.copy(first.id).remote_id,
      first.id,
      first.body.session.notes,
      v.p.roles[0].connection,
    ])
      assert.equal(text.includes(value), false);
    return facts;
  };
  let facts = await show();
  await facts.getByText(/Provider accepted the request/).waitFor();
  await facts.getByText('Unconfirmed', { exact: true }).waitFor();
  await auditScreen(page, 'light', 'Accepted memory pending readback');
  v.plan();
  await v.due(first.id);
  await v.wait(first.id);
  await page.reload();
  facts = await show();
  await facts.getByText('Confirmed by checking the saved revision').waitFor();
  assert.equal(await facts.getByText('Unconfirmed', { exact: true }).count(), 0);
  await auditScreen(page, 'light', 'Memory revision checked');
  await close();
});
