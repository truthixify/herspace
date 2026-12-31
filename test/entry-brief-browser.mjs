import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { extractText } from 'unpdf';
import { daily } from './daily-harness.mjs';
import { boxAccount } from './box-harness.mjs';
import { qualify, withPartners } from './partner-harness.mjs';
import { destination } from './pair-harness.mjs';
import { isolatedInstall } from './installed-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

const checkIn = 'Use this check-in in a visit brief';
const fromHistory = 'Use this entry in a visit brief';
const keep = 'Keep privately in Vault';
const review = 'Preview one-page brief';
const note = 'Walked home after lunch';
const privateNote = 'Private evening journal';
const question = 'Which changes should I track?';

async function capture({ click, page }, text, context) {
  await click('Quick check-in');
  if (context) await page.locator('select[name=pregnancy_context]').selectOption(context);
  await page.getByLabel('Notes', { exact: true }).fill(text);
  await click('Save check-in');
}

async function render({ click, button, page }) {
  const response = page.waitForResponse((r) => r.url().endsWith('/api/vault/visit-brief'));
  await click(review);
  const preview = await response;
  assert.equal(preview.status(), 200);
  await click('View PDF');
  await button('Enlarge PDF').waitFor();
  const copy = await preview.json();
  assert.equal(copy.preview, true);
  const text = await page.getByRole('region', { name: 'Accessible text' }).innerText();
  const pdf = await extractText(Uint8Array.from(Buffer.from(copy.pdfBase64, 'base64')), {
    mergePages: true,
  });
  assert.equal(pdf.totalPages, 1);
  for (const version of [text, copy.markdown, pdf.text]) {
    assert.ok(version.includes(note));
    assert.ok(!version.includes(privateNote));
    assert.doesNotMatch(version, /pregnan|uncertain|pregnancy_context/i);
  }
  return copy;
}

test('one check-in through a private review and optional Box delivery with only the selected bytes', async (t) => {
  const view = await daily(t, undefined, { width: 375, height: 812 }, async (context) =>
    destination(t, await boxAccount(t, context)),
  );
  const { click, page, button, db, close, prepared: box } = view;
  const appointments = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/appointments')
      appointments.push(request.method());
  });
  await capture(view, privateNote);
  await click('Done');
  await capture(view, note, 'uncertain');
  await button(checkIn).waitFor();
  assert.equal(
    db.prepare('SELECT pregnancy_context FROM daily_logs WHERE free_text=?').get(note)
      .pregnancy_context,
    'uncertain',
  );
  assert.equal(db.prepare('SELECT count(*) n FROM pregnancies').get().n, 0);
  await auditScreen(page, 'light', 'Check-in receipt with optional brief');
  await click(checkIn);
  await page.getByText('1 chosen · 1 left out of 2').waitFor();
  const filter = page.getByLabel('Show entries');
  assert.equal(await filter.inputValue(), 'picked');
  assert.equal(await page.getByLabel(new RegExp(privateNote)).count(), 0);
  await filter.selectOption('all');
  assert.equal(await page.getByLabel(new RegExp(privateNote)).isChecked(), false);
  assert.equal(await page.getByLabel(new RegExp(note)).isChecked(), true);
  assert.equal(
    await page.getByLabel('From', { exact: true }).inputValue(),
    await page.getByLabel('Through', { exact: true }).inputValue(),
  );
  await click('Write a question');
  await page.getByLabel('Question 1', { exact: true }).fill(question);
  const first = await render(view);
  assert.deepEqual(appointments, []);
  assert.ok(first.markdown.includes(question));
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  await click('Change selection');
  await page.getByLabel('Question 1', { exact: true }).fill('Can we review my notes?');
  const approved = await render(view);
  assert.ok(!approved.markdown.includes(question));
  assert.notEqual(first.previewId, approved.previewId);
  await click(keep);
  await button('Download one-page PDF').waitFor();
  await page.getByText('Saved privately in Vault. Nothing sent to Box.', { exact: true }).waitFor();
  const local = db.prepare('SELECT source_id,destination,pdf FROM brief_files').all();
  assert.equal(local.length, 1);
  assert.equal(local[0].source_id, approved.previewId);
  assert.equal(local[0].destination, 'local');
  assert.equal(Buffer.from(local[0].pdf).toString('base64'), approved.pdfBase64);
  assert.deepEqual(box.p.requests(), []);
  await page.getByRole('dialog').getByRole('button', { name: 'Review Box access' }).click();
  await page.getByText(/Choosing a folder won’t send your brief/).waitFor();
  assert.equal(await button('Return to visit brief').count(), 1);
  assert.equal(await button('Cancel').count(), 0);
  await click('Return to visit brief');
  await button('Download one-page PDF').waitFor();
  assert.deepEqual(box.p.requests(), []);
  await page.getByRole('dialog').getByRole('button', { name: 'Review Box access' }).click();
  await click('Allow Box file access');
  await click('Check my folders');
  await page.getByLabel(/^VisitBriefs/).check();
  await click('Use selected folders');
  const chosenFolder = page.getByText(/VisitBriefs · Folder 23/);
  await chosenFolder.waitFor();
  // WebKit can expose each text node as a separate accessibility element.
  assert.equal(await chosenFolder.evaluate((p) => p.childNodes.length), 1);
  await click('Return to visit brief');
  await page
    .getByRole('dialog')
    .getByText(/Can we review my notes/)
    .waitFor();
  await click('Save to Box');
  assert.deepEqual(box.writes(), []);
  const destinationLabel = page.getByText(`Box account ${box.route.account} · Folder 23`, {
    exact: true,
  });
  await destinationLabel.waitFor();
  assert.equal(await destinationLabel.evaluate((p) => p.childNodes.length), 1);
  await button('Confirm Box delivery').waitFor();
  await click('Cancel');
  await button('Save to Box').waitFor();
  assert.equal(await button('Confirm Box delivery').count(), 0);
  assert.deepEqual(box.writes(), []);
  assert.deepEqual(box.disk.read(), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM box_brief_parts').get().n, 0);
  assert.equal(db.prepare('SELECT destination FROM brief_files').get().destination, 'local');
  await click('Save to Box');
  await destinationLabel.waitFor();
  await click('Confirm Box delivery');
  await page
    .getByRole('dialog')
    .getByText(/PDF and Markdown saved in Box/)
    .waitFor();
  assert.equal(box.writes().length, 2);
  const files = box.disk.read();
  assert.equal(files.length, 2);
  assert.equal(files.find((f) => f.file.name.endsWith('.pdf')).body, approved.pdfBase64);
  assert.equal(
    Buffer.from(files.find((f) => f.file.name.endsWith('.md')).body, 'base64').toString('utf8'),
    approved.markdown,
  );
  assert.ok(files.every((f) => f.file.parent.id === '23'));
  const verify = button('Check saved copies in Box');
  await verify.waitFor();
  const seen = box.p.requests().length;
  await verify.click();
  await page.getByText('Both Box copies match this brief.').waitFor();
  assert.equal(box.writes().length, 2);
  const reads = box.p.requests().slice(seen);
  assert.ok(reads.every((r) => r.method === 'GET'));
  assert.equal(reads.filter((r) => r.path.endsWith('/content')).length, 2);
  await auditScreen(page, 'light', 'Verified Box copies');
  await page.route('**/api/vault/visit-brief', (route) => route.abort('internetdisconnected'), {
    times: 1,
  });
  await page.route('**/api/vault/records?*', (route) => route.abort('internetdisconnected'), {
    times: 1,
  });
  await verify.click();
  await page.getByText(/Couldn’t verify both Box copies/).waitFor();
  assert.equal(await page.getByText('Both Box copies match this brief.').count(), 0);
  assert.equal(await button('Download one-page PDF').isEnabled(), true);
  assert.equal(await verify.isEnabled(), true);
  assert.equal(box.writes().length, 2);
  box.disk.write(files.slice(1));
  await verify.click();
  await page.getByText(/Couldn’t verify both Box copies/).waitFor();
  assert.equal(await page.getByText('Both Box copies match this brief.').count(), 0);
  assert.equal(await button('Confirm Box delivery').count(), 0);
  assert.equal(box.writes().length, 2);
  assert.deepEqual(box.disk.read(), files.slice(1));
  box.disk.write(files);
  const response = page.waitForResponse((r) => r.url().endsWith('/api/vault/visit-brief'));
  await verify.click();
  await page.getByText('Both Box copies match this brief.').waitFor();
  assert.equal(box.writes().length, 2);
  assert.deepEqual(box.disk.read(), files);
  const body = await (await response).json();
  assert.equal(body.verifiedBox, true);
  body.delivery.proofs[0].version += '0';
  await page.route('**/api/vault/visit-brief', (route) => route.fulfill({ json: body }), {
    times: 1,
  });
  await verify.click();
  await page.getByText(/Couldn’t verify both Box copies/).waitFor();
  assert.equal(await page.getByText('Both Box copies match this brief.').count(), 0);
  assert.equal(box.writes().length, 2);
  await close();
});

test('a device must recheck the approved page before exporting, even when another correction has not reached the open sheet', async (t) => {
  const view = await daily(t);
  const { page, click, button, context, open, db, a, close } = view;
  await capture(view, note);
  await click(checkIn);
  const preview = await render(view);
  await click(keep);
  const copy = button('Download one-page PDF');
  await copy.waitFor();
  const downloads = [];
  page.on('download', (file) => downloads.push(file));
  const success = page.waitForEvent('download');
  await copy.click();
  const file = await success;
  assert.ok(readFileSync(await file.path()).equals(Buffer.from(preview.pdfBase64, 'base64')));
  await page.getByText(/File sent to this device/).waitFor();
  const peer = await open(a.client('web'));
  await context.setOffline(true);
  await peer.click('History');
  await peer.page.locator('dialog .rights-menu button', { hasText: note }).click();
  await peer.click('Edit entry');
  await peer.page.getByLabel('Energy out of 5').fill('3');
  await peer.click('Review changes');
  await peer.click('Save correction');
  await peer.page.getByText(/Correction saved/).waitFor();
  assert.equal(db.prepare('SELECT outdated FROM brief_files').get().outdated, 1);
  await copy.click();
  await page.getByText(/Couldn’t verify this copy|File sent to this device/).waitFor();
  assert.equal(await page.getByText(/File sent to this device/).count(), 0);
  assert.equal(downloads.length, 1);
  await context.setOffline(false);
  await page.getByText(/This brief is out of date/).waitFor();
  assert.equal(await copy.count(), 0);
  assert.equal(downloads.length, 1);
  await peer.close();
  await close();
});

test('downloading checks both reviewed files and the freshness flag before handing off any bytes', async (t) => {
  const view = await daily(t);
  const { page, click, button, close } = view;
  await capture(view, note);
  await click(checkIn);
  const preview = await render(view);
  await click(keep);
  const copy = button('Download one-page PDF');
  await copy.waitFor();
  const downloads = [];
  page.on('download', (file) => downloads.push(file));
  const response = await view.a.web.send('vault/records?id=' + preview.previewId + '&includePdf=1');
  assert.equal(response.status, 200);
  assert.equal(response.body.outdated, false);
  for (const change of [{ text: privateNote }, { pdfBase64: 'AQ==' }, { outdated: null }]) {
    await page.route(
      '**/api/vault/records?*includePdf=1',
      (route) => route.fulfill({ json: { ...response.body, ...change } }),
      { times: 1 },
    );
    const request = page.waitForResponse((response) => response.url().includes('includePdf=1'));
    await copy.click();
    await request;
    await page
      .getByRole('alert')
      .filter({ hasText: /Reopen the brief and review it again/ })
      .waitFor();
    assert.equal(downloads.length, 0);
    assert.equal(await page.getByText(privateNote).count(), 0);
  }
  await click('Close');
  await page.getByRole('button', { name: /Visit Brief .*\.pdf/ }).click();
  const next = page.waitForEvent('download');
  await copy.click();
  const file = await next;
  assert.ok(readFileSync(await file.path()).equals(Buffer.from(preview.pdfBase64, 'base64')));
  assert.equal(downloads.length, 1);
  await close();
});

test('removing a corrected source clears the original text from an already outdated brief on another device', async (t) => {
  const view = await daily(t);
  const { page, click, button, db, a, s, open, close } = view;
  await capture(view, note);
  await click(checkIn);
  await render(view);
  await click(keep);
  await button('Download one-page PDF').waitFor();
  const peerDevice = a.client('web');
  const peer = await open(peerDevice);
  await peer.click('History');
  await peer.page.locator('dialog .rights-menu button', { hasText: note }).click();
  await peer.click('Edit entry');
  await peer.page.getByLabel('Energy out of 5').fill('3');
  await peer.click('Review changes');
  await peer.click('Save correction');
  await peer.page.getByText(/Correction saved/).waitFor();
  await page.getByText(/This brief is out of date/).waitFor();
  const original = page.locator('.brief-text').getByText(note, { exact: false });
  await original.waitFor();
  const id = db.prepare('SELECT id FROM daily_logs').get().id;
  const proof = await s.elevated(a, peerDevice, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision: 2,
    cleanup: false,
  });
  const result = await peerDevice.send('history/log/' + id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"2"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(result.status, 200);
  assert.equal(db.prepare('SELECT pdf FROM brief_files').get().pdf, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM brief_selections').get().n, 0);
  await page.getByText(/A source was removed/).waitFor();
  assert.equal(
    db.prepare("SELECT revision FROM entry_sources WHERE kind='report'").get().revision,
    2,
  );
  assert.equal(db.prepare('SELECT count(*) AS n FROM entry_versions').get().n, 0);
  assert.equal(await original.count(), 0);
  assert.equal(await button('Download one-page PDF').count(), 0);
  await peer.close();
  await close();
});

test('a corrected entry uses its new revision and another correction invalidates a preview', async (t) => {
  const view = await daily(t, undefined, { width: 320, height: 710 });
  const { page, button, click, db, open, a, close } = view;
  await capture(view, note);
  await click('Done');
  const edit = async (screen, energy) => {
    await screen.click('History');
    await screen.page.locator('dialog .rights-menu button', { hasText: note }).click();
    await screen.click('Edit entry');
    await screen.page.getByLabel('Energy out of 5').fill(energy);
    await screen.click('Review changes');
    await screen.click('Save correction');
    await screen.page.getByText(/Correction saved/).waitFor();
  };
  await edit(view, '4');
  await button(fromHistory).waitFor();
  await click(fromHistory);
  await page.getByText('1 chosen · 0 left out of 1').waitFor();
  assert.equal(await page.getByLabel(/revision 2.*Energy 4/).isChecked(), true);
  const first = await render(view);
  assert.ok(first.markdown.includes('Energy 4/5'));
  const peer = await open(a.client('web'));
  await edit(peer, '3');
  await click(keep);
  await page
    .getByRole('alert')
    .filter({ hasText: /changed|compare/i })
    .waitFor();
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  await click('Change selection');
  await click('Remove Check-in · selection 1 · revision 2');
  await page.getByLabel(/revision 3.*Energy 3/).check();
  const next = await render(view);
  assert.ok(next.markdown.includes('Energy 3/5'));
  assert.ok(!next.markdown.includes('Energy 4/5'));
  await click(keep);
  await button('Download one-page PDF').waitFor();
  assert.equal(db.prepare('SELECT destination FROM brief_files').get().destination, 'local');
  await peer.close();
  await close();
});

for (const channel of ['ios', 'android'])
  test(channel + ' bridge offers a brief only for the synced active entry', async (t) => {
    const view = await isolatedInstall(t, channel, { goal: 'cycle' });
    const { page, click, app, button } = view;
    app.offline = true;
    await capture(view, privateNote);
    await click('Done');
    await capture(view, note);
    const receipt = page.getByRole('dialog').getByRole('status').filter({
      hasText: 'Saved on this phone. History updates after sync.',
    });
    await receipt.waitFor();
    assert.equal(await receipt.count(), 1);
    assert.equal(await button(checkIn).count(), 0);
    assert.equal(JSON.parse(app.file).items.length, 2);
    app.offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await button(checkIn).waitFor();
    assert.equal(JSON.parse(app.file).items.length, 0);
    assert.equal(app.posts.length, 2);
    await click(checkIn);
    await page.getByText('1 chosen · 1 left out of 2').waitFor();
    await render(view);
    await click(keep);
    await button('Download one-page PDF').waitFor();
    assert.deepEqual(app.errors, []);
  });

test('recover Box availability inside the kept brief without a reload, consent or transfer', async (t) => {
  const view = await daily(t, undefined, { width: 375, height: 812 }, ({ s, a }) =>
    withPartners(s, a),
  );
  const { s, button, click, page, close, prepared: partner } = view;
  await capture(view, note);
  await click(checkIn);
  const reviewed = await render(view);
  await click(keep);
  await button('Download one-page PDF').waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Review Box access' }).click();
  await page.getByText(/Box sign-in is unavailable/).waitFor();
  assert.equal(await button('Allow Box file access').count(), 0);
  await click('Check Box access again');
  await page.getByRole('status').filter({ hasText: 'Box is still unavailable' }).waitFor();
  // Only the registry changes. No other client is present to trigger a state update.
  partner.write();
  assert.equal((await qualify(s, [partner.settings])).issues, 0);
  await click('Check Box access again');
  await button('Allow Box file access').waitFor();
  assert.equal(await button('Check my folders').count(), 0);
  assert.deepEqual(partner.requests(), []);
  await click('Return to visit brief');
  await button('Download one-page PDF').waitFor();
  const saved = view.db.prepare('SELECT source_id,pdf,destination FROM brief_files').all();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].source_id, reviewed.previewId);
  assert.equal(saved[0].destination, 'local');
  assert.equal(Buffer.from(saved[0].pdf).toString('base64'), reviewed.pdfBase64);
  assert.equal(
    view.db.prepare("SELECT count(*) n FROM consent_events WHERE purpose='box' AND granted=1").get()
      .n,
    0,
  );
  await close();
});

test('a single selected history entry beyond the first sixty opens directly for review on a narrow phone', async (t) => {
  const view = await daily(t, { goal: 'cycle' }, { width: 320, height: 720 }, undefined, {
    touch: true,
  });
  const { a, page, button, click, close } = view;
  await capture(view, note);
  await button(checkIn).waitFor();
  const peer = a.client('web');
  for (let i = 0; i < 61; i++) {
    const next = await peer.captured('logs', {
      free_text: privateNote + ' ' + i,
      occurredAt: new Date().toISOString(),
    });
    assert.equal(next.status, 200);
  }
  const pages = [];
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (u.pathname === '/api/vault/brief-sources')
      pages.push([u.searchParams.get('offset'), r.status()]);
  });
  await click(checkIn);
  const filter = page.getByLabel('Show entries');
  await filter.waitFor();
  assert.equal(await filter.inputValue(), 'picked');
  await page.getByText('1 chosen · 61 left out of 62').waitFor();
  assert.deepEqual(pages, [
    [null, 200],
    ['60', 200],
  ]);
  assert.equal(await page.locator('.visit-choice').count(), 1);
  assert.equal(await page.getByLabel(new RegExp(note)).isChecked(), true);
  assert.equal(await page.getByText(new RegExp(privateNote)).count(), 0);
  assert.equal(
    await page.locator('.visit-choices').evaluate((e) => e.scrollHeight > e.clientHeight + 1),
    false,
  );
  await filter.selectOption('all');
  assert.equal(await page.locator('.visit-choice').count(), 62);
  assert.equal(await page.locator('.visit-choice input:checked').count(), 1);
  await filter.selectOption('picked');
  await auditScreen(page, 'light', 'Only the selected check-in on a narrow phone');
  await render(view);
  await click('Change selection');
  await click('Clear selections');
  assert.equal(await filter.inputValue(), 'all');
  assert.equal(await page.locator('.visit-choice input:checked').count(), 0);
  await close();
});
