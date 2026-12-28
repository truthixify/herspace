import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { daily } from './daily-harness.mjs';
import { boxAccount } from './box-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { renderPdf } from '../src/vault/pdf.ts';

test('private picker explains destination and limits, retries a rejected scan and recovers the exact selected document', async (t) => {
  const {
    click,
    page,
    prepared: box,
    close,
  } = await daily(t, undefined, { width: 320, height: 746 }, (x) => boxAccount(t, x));
  const input = page.getByLabel('Choose a report', { exact: true });
  let sent = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/api/vault/local')) sent++;
  });
  await click('Vault');
  await click('Add a private report');
  await page.getByText(/50 MiB including headers/).waitFor();
  await page.getByText(/sends nothing to Box/).waitFor();
  await auditScreen(page, 'light', 'Private report picker');
  await input.setInputFiles({
    name: 'report.jpg',
    mimeType: 'image/jpeg',
    buffer: Buffer.from('none'),
  });
  await page.getByRole('alert').filter({ hasText: 'searchable PDF' }).waitFor();
  await input.evaluate((element) => {
    const selection = new DataTransfer();
    selection.items.add(
      new File([new Uint8Array(50 * 1024 * 1024 - 1)], 'book.pdf', { type: 'application/pdf' }),
    );
    element.files = selection.files;
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.getByRole('alert').filter({ hasText: 'over 50 MiB' }).waitFor();
  assert.equal(sent, 0);
  const blank = await renderPdf('Scan', (d) => d.rect(10, 10, 50, 50).fill());
  await input.setInputFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: blank });
  await click('Keep in my private space');
  await page.getByText(/request a searchable copy/).waitFor();
  await auditScreen(page, 'light', 'Unreadable report');
  const name = 'private-notes-' + 'a'.repeat(75) + '.md';
  const buffer = Buffer.from(
    '**Report date**: 2026-02-01\nStudy notes\n<img src=x onerror="document.title=123">',
  );
  await input.setInputFiles({ name, mimeType: 'text/markdown', buffer });
  await page.getByText(name, { exact: true }).waitFor();
  await auditScreen(page, 'light', 'File preflight');
  await click('Keep in my private space');
  await page.getByText(/Private space · \d+ bytes/).waitFor();
  await page.getByText(/Report date · Feb 1, 2026/).waitFor();
  assert.equal(
    await page.getByRole('dialog').locator('.record-text').textContent(),
    buffer.toString(),
  );
  assert.equal(await page.locator('.record-text img').count(), 0);
  await auditScreen(page, 'light', 'Original document');
  const download = page.waitForEvent('download');
  await click('Download original');
  const copy = await download;
  assert.equal(copy.suggestedFilename(), name);
  assert.deepEqual(readFileSync(await copy.path()), buffer);
  assert.equal(sent, 2);
  assert.deepEqual(box.p.requests(), []);
  await click('Close');
  await page.reload();
  await click('Vault');
  await page.getByRole('button', { name: new RegExp('^' + name.replace('.md', '[.]md')) }).click();
  await page.getByText(/Private space · \d+ bytes/).waitFor();
  await close();
});

test('Box destination is visible before an upload and the viewer waits for exact remote bytes', async (t) => {
  const {
    click,
    page,
    prepared: box,
    close,
  } = await daily(t, undefined, { width: 390, height: 844 }, async (x) => {
    const b = await boxAccount(t, x);
    await b.choose({ briefs: null });
    return b;
  });
  const { file, bytes } = box.document();
  const path = '/v1/gateway/box/' + box.route.connection + '/api/2.0/files/content';
  box.raw[path] = { status: 201, body: { entries: [file] } };
  box.apply();
  await click('Use evening dark theme');
  await click('Vault');
  await click('Save to Box');
  await page.getByText(/folder 22/).waitFor();
  await page
    .getByLabel('Choose a report', { exact: true })
    .setInputFiles({ name: file.name, buffer: bytes, mimeType: 'text/plain' });
  await page.getByText(file.name, { exact: true }).waitFor();
  await auditScreen(page, 'dark', 'Confirm Box upload');
  assert.ok(!box.p.requests().some((r) => r.path === path));
  await click('Confirm Box upload');
  await page.getByText(/File 101 · Version 1001/).waitFor();
  assert.equal(box.p.requests().filter((r) => r.path === path).length, 1);
  assert.equal(box.p.requests().filter((r) => r.query === '?version=1001').length, 1);
  await close();
});
