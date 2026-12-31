import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily } from './daily-harness.mjs';
import { library, boxAccount } from './box-harness.mjs';
import { withPartners } from './partner-harness.mjs';
import { boxBroker } from './box-link-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('Vault keeps Box access off after cancellation and detects a decision on another device', async (t) => {
  const {
    click,
    button,
    page,
    a,
    prepared: box,
    close,
  } = await daily(t, { declineSharing: false }, { width: 350, height: 620 }, async (context) =>
    boxAccount(t, context),
  );
  const grants = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/consents/box')
      grants.push(request.postDataJSON().granted);
  });
  await click('Vault');
  await click('Review Box access');
  const sheet = page.getByRole('dialog', { name: 'Your Box account' });
  await sheet.getByText('What Box receives', { exact: true }).waitFor();
  await sheet.getByText(box.consent.decline, { exact: true }).waitFor();
  assert.equal((await sheet.innerText()).match(/root_readwrite/g)?.length, 1);
  assert.equal(await page.locator('dialog[open]').count(), 1);
  await click('Cancel');
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual(grants, []);
  await click('Review Box access');
  await button('Allow Box file access').waitFor();
  const peer = a.client('web');
  const result = await peer.send('consents/box', {
    method: 'PUT',
    body: { granted: false, version: box.consent.version, approval: box.consent.approval },
  });
  assert.equal(result.status, 200);
  await button('Review updated access').waitFor();
  assert.equal(await button('Allow Box file access').count(), 0);
  await click('Review updated access');
  await button('Allow Box file access').waitFor();
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual(grants, []);
  assert.equal((await box.p.decisions()).find((c) => c.purpose === 'box').enabled, false);
  assert.deepEqual(box.p.requests(), []);
  await close();
});

test('Box review, selection, applicable transfer, superseded version and withdrawal in narrow Vault', async (t) => {
  const {
    click,
    button,
    page,
    prepared: box,
    close,
  } = await daily(t, undefined, { width: 320, height: 740 }, async (x) => boxAccount(t, x));
  const { file } = box.document();
  box.list('22', [file]);
  box.apply();
  await click('Vault');
  await click('Review Box access');
  await page.getByText('root_readwrite', { exact: true }).waitFor();
  await auditScreen(page, 'light', 'Box full scope');
  assert.equal(box.p.requests().length, 0);
  await click('Allow Box file access');
  await click('Check my folders');
  await page.getByLabel(/^Records/).check();
  await auditScreen(page, 'light', 'Box folder selection');
  await click('Use selected folders');
  await button('Import this file · visit-note.txt version 1001').waitFor();
  assert.ok(!box.p.requests().some((r) => r.path.includes('/files/')));
  await auditScreen(page, 'light', 'Box version list');
  await click('Import this file · visit-note.txt version 1001');
  await page.getByText('Review extracted results', { exact: true }).waitFor();
  await page.getByText(/File 101 · Version 1001/).waitFor();
  await click('Close');
  const next = box.document({ version: '2100' });
  box.list('22', [next.file]);
  box.apply();
  await click('Sync from Box');
  await page.getByText(/A new version needs review/).waitFor();
  await click('Close');
  await page.getByText(/This Box source changed/).waitFor();
  await click('Sync from Box');
  await click('Import new version · visit-note.txt version 2100');
  await page.getByText(/File 101 · Version 2100/).waitFor();
  await click('Close');
  await click('Manage Box access');
  await click('Turn off Box sharing');
  await click('Confirm disconnection');
  await page.getByText(/File sharing is off. Copies in Box/).waitFor();
  await click('Close');
  assert.equal(await button('Sync from Box').count(), 0);
  await page
    .getByRole('button', { name: /visit-note.txt/ })
    .first()
    .click();
  await page.getByText(/File 101 · Version 2100/).waitFor();
  const peer = box.a.client('ios');
  const { id, revision } = (await peer.send('vault/records')).body.records[0];
  const proof = await box.s.elevated(box.a, peer, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision,
    cleanup: false,
  });
  const removed = await peer.send('history/report/' + id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(removed.status, 200);
  await page.getByText(/This record is no longer available in your Vault/).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.getByText(/File 101 · Version 2100/).count(), 0);
  await close();
});
test('browser returns to Vault on cancellation and connection with a separate account check and no content until approval', async (t) => {
  const {
    click,
    button,
    page,
    prepared: { p, b },
    close,
  } = await daily(t, undefined, { width: 390, height: 844 }, async ({ s, a }) => ({
    p: await withPartners(s, a, []),
    b: await boxBroker(t, s),
  }));
  await click('Use evening dark theme');
  await click('Vault');
  await click('Review Box access');
  await button('Continue to Box').waitFor();
  await auditScreen(page, 'dark', 'Box authorization');
  await click('Continue to Box');
  await page.getByRole('link', { name: 'Cancel Box' }).click();
  await page.getByText(/Box sign-in was cancelled/).waitFor();
  assert.equal(b.effects.connections.length, 0);
  await click('Close');
  await click('Review Box access');
  await click('Continue to Box');
  await page.getByRole('link', { name: 'Approve Box' }).click();
  await page.getByText('Box account ' + b.effects.account, { exact: true }).waitFor();
  assert.equal(b.effects.connections[0].sprite_count, 0);
  assert.equal(new URL(page.url()).hash, '');
  const role = { role: 'box', connection: b.effects.connections[0].id, account: b.effects.account };
  p.write([role], library(role).raw);
  await click('Connect this account');
  await button('Allow Box file access').waitFor();
  assert.equal(b.effects.connections[0].sprite_count, 1);
  assert.equal((await p.decisions()).find((c) => c.purpose === 'box').enabled, false);
  assert.equal(p.requests().length, 0);
  await click('Disconnect Box');
  await click('Confirm disconnection');
  await page.getByText(/Box was disconnected/).waitFor();
  assert.equal(b.effects.connections[0].sprite_count, 0);
  assert.equal(p.requests().length, 0);
  await close();
});
