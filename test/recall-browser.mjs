import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily } from './daily-harness.mjs';
import { attachIndex } from './index-harness.mjs';
import { qualify } from './partner-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

async function friend(t) {
  const env = await daily(t, undefined, { width: 320, height: 732 }, async ({ s, a }) => {
    const v = await attachIndex(t, s, a);
    assert.equal((await qualify(s, [v.p.settings])).issues, 0);
    await v.permit();
    return v;
  });
  const { page, click, prepared: v } = env;
  const card = page.getByRole('group', { name: 'History evidence' }).last();
  const ask = async (text = 'What helped my cramps last time?') => {
    const count = await page.locator('.source-link').count();
    await page.getByLabel('Your message').fill(text);
    await click('Send message');
    await page.locator('.source-link').nth(count).waitFor();
  };
  return { ...env, v, card, ask };
}

test('a narrow phone opens exactly the cited outcome, and a second device correction retracts the answer', async (t) => {
  const { page, click, button, v, ask, card, close } = await friend(t);
  const notes = 'Slowly through cramps';
  const target = await v.outcome({ notes });
  const { revision } = await v.wait(target.id);
  const unrelated = await v.outcome({ notes: 'Headache at dusk', activity: 'quiet-room' });
  await v.wait(unrelated.id);
  await click('Homegirl');
  await ask();
  await card.getByText('Personal memory · Pinecone').waitFor();
  await card.getByText('You marked it helpful · Revision ' + revision).waitFor();
  assert.equal(await card.getByRole('button').count(), 1);
  await auditScreen(page, 'light', 'Homegirl and one dated outcome');
  await click('Use evening dark theme');
  await auditScreen(page, 'dark', 'Homegirl and one dated outcome');
  await card.getByRole('button').click();
  const sheet = page.getByRole('dialog', { name: 'History' });
  await sheet.getByText(notes, { exact: true }).waitFor();
  await sheet.getByText(new RegExp('Version ' + revision)).waitFor();
  assert.equal(await sheet.getByText('Headache at dusk').count(), 0);
  await button('Edit entry').waitFor();
  await page.reload();
  await click('Homegirl');
  await card.getByText('Personal memory · Pinecone').waitFor();
  const other = v.a.client('ios');
  const result = await other.send('history/care/' + target.id, {
    method: 'PATCH',
    headers: { 'if-match': '"' + revision + '"' },
    body: { helped: -1, pain_after: 7 },
  });
  assert.equal(result.status, 200, result.body.error);
  await v.wait(target.id);
  await page.getByText('Source no longer in use').waitFor();
  assert.equal(await page.getByText(/as helpful/).count(), 0);
  await ask();
  await card.getByText('You marked it unhelpful · Revision ' + (revision + 1)).waitFor();
  const proof = await v.s.elevated(v.a, other, 'remove', randomUUID(), {
    type: 'entry',
    id: target.id,
    revision: revision + 1,
    cleanup: true,
  });
  const deletion = await other.send('history/care/' + target.id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"' + (revision + 1) + '"' },
    body: { confirm: true, cleanup: true },
  });
  assert.equal(deletion.status, 200, deletion.body.error);
  assert.equal(deletion.body.removal.memory, 'verified-removed');
  await card.getByText('Source no longer in use').waitFor();
  assert.equal(await page.getByText(/as unhelpful/).count(), 0);
  await ask();
  await card.getByRole('button', { name: 'Browse History' }).waitFor();
  assert.equal(await page.getByText(/7 before and/).count(), 0);
  await close();
});
test('no strong result offers History and a real check-in, and reports when only local history is used', async (t) => {
  const { page, click, v, ask, card, close } = await friend(t);
  await click('Homegirl');
  await ask();
  await card.getByRole('button', { name: 'Browse History' }).click();
  await page.getByRole('dialog', { name: 'History' }).waitFor();
  await page.reload();
  await click('Homegirl');
  await card.getByRole('button', { name: 'Quick check-in' }).click();
  await page.getByRole('dialog', { name: 'Quick check-in' }).waitFor();
  await page.reload();
  const target = await v.outcome({ notes: 'For cramps' });
  await v.wait(target.id);
  v.plan({ searchFailure: 503 });
  await click('Homegirl');
  await ask();
  await card.getByText('Memory unavailable · Checked History').waitFor();
  await v.permit(false);
  const count = v.calls('search').length;
  await ask();
  await card.getByText('Memory off · Checked History').waitFor();
  assert.equal(v.calls('search').length, count);
  await card.getByRole('button').click();
  await page
    .getByRole('dialog', { name: 'History' })
    .getByText('For cramps', { exact: true })
    .waitFor();
  await close();
});
