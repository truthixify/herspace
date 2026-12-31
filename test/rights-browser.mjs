import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { installAccessibilityChecks, auditScreen } from '../scripts/check-accessibility.mjs';

async function accountPage(t) {
  const s = await browserService(t, await privateServices(t));
  const a = await s.account();
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
    if (id === s.fields.session) s.fields.active = false;
  };
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  assert.equal((await a.web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  const record = randomUUID();
  const logged = await a.web.captured('logs', { free_text: record });
  assert.equal(logged.status, 200);
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  });
  await context.addCookies([
    {
      name: '__Host-herspace_device',
      value: a.web.token,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
      url,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(7600);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const errors = [],
    downloads = [];
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('download', (d) => downloads.push(d));
  await page.goto(url + '/app');
  await button('Account & privacy').click();
  const approve = async (label, decision = 'Approve', user = a.user) => {
    Object.assign(s.fields, {
      user,
      session: 'session_' + randomUUID().replaceAll('-', ''),
      active: true,
    });
    await button(label).click();
    await page.getByRole('link', { name: decision, exact: true }).click();
  };
  const clean = async () => {
    const state = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    assert.doesNotMatch(
      state,
      /verifier|attempt|proof|providerSession|user_|access_token|refresh_token/,
    );
    assert.ok(!state.includes(record));
    assert.doesNotMatch(
      await page.locator('body').innerText(),
      /Iris|June|simulated|preview identity/i,
    );
    assert.deepEqual(errors, []);
    await context.close();
  };
  return {
    s,
    a,
    url,
    context,
    page,
    button,
    approve,
    record,
    id: logged.body.log.id,
    downloads,
    clean,
  };
}
test('export keeps the format but prepares and downloads nothing on cancellation, mismatched identity or expired proof', async (t) => {
  const { s, page, button, approve, downloads, clean, record } = await accountPage(t);
  await button('Export my history').click();
  const format = page.getByLabel('File format');
  await format.selectOption('json');
  await approve('Verify for export', 'Cancel');
  await page.getByText('Verification cancelled.').waitFor();
  assert.equal(await format.inputValue(), 'json');
  await approve('Verify for export', 'Approve', 'user_' + randomUUID().replaceAll('-', ''));
  await page.getByText('Your account could not be verified.').waitFor();
  assert.equal(await format.inputValue(), 'json');
  assert.equal(s.calls.filter((p) => p === '/api/exports').length, 0);
  await approve('Verify for export');
  await button('Prepare export').waitFor();
  assert.equal(
    s.db
      .prepare(
        "UPDATE identity_attempts SET expires=0 WHERE purpose='export' AND result='verified'",
      )
      .run().changes,
    1,
  );
  await button('Prepare export').click();
  await page.getByText(/verification is no longer valid/i).waitFor();
  assert.equal(await format.inputValue(), 'json');
  assert.equal(downloads.length, 0);
  assert.equal(s.calls.filter((p) => p.includes('/download')).length, 0);
  await approve('Verify for export');
  await button('Prepare export').waitFor();
  await auditScreen(page, 'light', 'confirm history export');
  await button('Prepare export').click();
  const sent = page.waitForEvent('download');
  await button('Download JSON').click();
  const file = await sent;
  assert.equal(file.suggestedFilename(), 'herspace-history.json');
  const json = JSON.parse(await readFile(await file.path(), 'utf8'));
  assert.ok(JSON.stringify(json).includes(record));
  assert.equal(downloads.length, 1);
  await clean();
});
test('only a reviewed record is erased and its receipt needs separate verification', async (t) => {
  const { s, a, page, button, approve, record, id, clean } = await accountPage(t);
  await button('Remove an entry').click();
  await page.getByRole('button', { name: new RegExp(record) }).click();
  await page.getByLabel('Also request memory cleanup by record ID').check();
  await approve('Verify for entry removal');
  await button('Confirm entry removal').waitFor();
  assert.equal(await page.getByLabel('Also request memory cleanup by record ID').isChecked(), true);
  assert.equal((await a.web.send('history/log/' + id)).status, 200);
  await auditScreen(page, 'light', 'confirm removal');
  await button('Confirm entry removal').click();
  await page.getByText('Removed from active storage.', { exact: false }).waitFor();
  assert.equal((await a.web.send('history/log/' + id)).status, 404);
  const reference = await page.locator('.reference span').innerText();
  await approve('Verify and check status');
  await button('Check status').waitFor();
  assert.equal(await page.getByLabel('Receipt ID').inputValue(), reference);
  await button('Check status').click();
  await page.getByText('Status checked after verification').waitFor();
  assert.equal(s.calls.filter((p) => p.endsWith('/removals/' + reference)).length, 1);
  await clean();
});
test('closure cancellation preserves access and a signed-out owner can retrieve and retry an interrupted closure', async (t) => {
  const { s, a, page, button, approve, clean, context, url } = await accountPage(t);
  await button('Close my account').click();
  const agreement = page.getByLabel('I understand that closing is permanent');
  await agreement.check();
  await approve('Verify for account closure', 'Cancel');
  await page.getByText('Verification cancelled.').waitFor();
  assert.equal(await agreement.isChecked(), true);
  assert.equal(s.calls.filter((p) => p === '/api/account/closure').length, 0);
  assert.equal((await a.web.send('state')).status, 200);
  await approve('Verify for account closure');
  await button('Close my account permanently').waitFor();
  s.effects.blocked = true;
  await button('Close my account permanently').click();
  await page.getByText(/Active removal is blocked/).waitFor();
  const reference = await page.locator('.reference span').innerText();
  assert.equal(
    (await context.cookies(url)).filter((c) => c.name === '__Host-herspace_device').length,
    0,
  );
  await button('Done').click();
  await button('Check removal status').click();
  await page.getByLabel('Receipt ID').fill(reference);
  await approve('Verify and check status');
  await button('Check status').click();
  await page.getByLabel('Retry the blocked removal').check();
  await approve('Verify and retry');
  await button('Confirm retry').waitFor();
  assert.equal(s.calls.filter((p) => p.endsWith('/retry')).length, 0);
  s.effects.blocked = false;
  await button('Confirm retry').click();
  await page.getByText('Removed from active storage.', { exact: false }).waitFor();
  assert.equal(s.calls.filter((p) => p.endsWith('/retry')).length, 1);
  assert.equal(
    (await context.cookies(url)).filter((c) => c.name === '__Host-herspace_device').length,
    0,
  );
  await clean();
});

test('withdrawn memory uses its own confirmation and retains the source when no copies were shared', async (t) => {
  const { s, a, page, button, approve, clean, id } = await accountPage(t);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  try {
    const write = db.prepare(
      "INSERT INTO consent_events(profile_id,purpose,version,granted,destination,effective_at) VALUES('owner','memory',1,?,?,?)",
    );
    const destination = randomUUID();
    for (const grant of [1, 0]) write.run(grant, destination, new Date().toISOString());
  } finally {
    db.close();
  }
  await page.reload();
  await button('Account & privacy').click();
  await button('Sharing choices').click();
  await button('Remove past memory copies').click();
  await page.getByLabel('I authorize removal of these memory copies').check();
  await approve('Verify for memory cleanup');
  await button('Confirm memory cleanup').waitFor();
  assert.equal(s.calls.filter((p) => p === '/api/removals').length, 0);
  await button('Confirm memory cleanup').click();
  await page.getByText('No shared memory copies were recorded for this request.').waitFor();
  await page.getByText('Your local entries were retained.').waitFor();
  assert.equal((await a.web.send('history/log/' + id)).status, 200);
  await clean();
});

test('an interrupted export returns the original download after restart and prevents a second ready copy', async (t) => {
  const { s, a, page, button, approve, downloads, clean, record } = await accountPage(t);
  await button('Export my history').click();
  await approve('Verify for export');
  await button('Prepare export').click();
  await button('Download text').waitFor();
  const pending = async () => (await a.web.send('exports/available')).body.tickets;
  const initial = await pending();
  assert.equal(initial.length, 1);
  await page.route('**/api/exports/*/download', (route) => route.abort('connectionreset'), {
    times: 1,
  });
  await button('Download text').click();
  await page.getByText(/Download interrupted/).waitFor();
  assert.deepEqual(await pending(), initial);
  assert.equal(downloads.length, 0);
  await page.reload();
  await button('Account & privacy').click();
  await button('Export my history').click();
  await button('Download text').waitFor();
  assert.equal(s.calls.filter((p) => p === '/api/exports').length, 1);
  const sent = page.waitForEvent('download');
  await button('Download text').click();
  const file = await sent;
  assert.equal(file.suggestedFilename(), 'herspace-history.txt');
  const text = await readFile(await file.path(), 'utf8');
  assert.ok(text.includes(record));
  assert.ok(text.includes('TIMELINE'));
  assert.deepEqual(await pending(), []);
  assert.equal(downloads.length, 1);
  assert.equal((await a.web.send('exports/' + initial[0].id + '/download')).status, 410);
  await clean();
});
