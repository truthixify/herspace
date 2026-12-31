import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('returning to a scrolled history keeps the selected row through an interrupted refresh', async (t) => {
  const { a, click, page, button, close } = await daily(t, undefined, { width: 340, height: 490 });
  const writer = a.client('web');
  for (let i = 0; i < 6; i++) {
    const saved = await writer.captured('logs', {
      free_text: 'Entry for navigation ' + i,
      occurredAt: new Date().toISOString(),
    });
    assert.equal(saved.status, 200);
  }
  await click('History');
  const sheet = page.getByRole('dialog', { name: 'History' });
  const list = sheet.locator('.rights-menu');
  const row = list.getByRole('button', { name: /Entry for navigation 1/ });
  const top = () => sheet.locator('.sheet-body').evaluate((node) => node.scrollTop);
  await row.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  const before = await top();
  assert.ok(before > 0);
  await row.click();
  await button('Edit entry').waitFor();
  const release = Promise.withResolvers();
  await page.route(
    '**/api/history?*',
    async (route) => {
      await release.promise;
      await route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
    },
    { times: 1 },
  );
  try {
    await click('All entries');
    await sheet.locator('.rights-menu[aria-busy="true"]').waitFor();
    assert.equal(await row.evaluate((node) => document.activeElement === node), true);
    assert.equal(await top(), before);
    assert.equal(await list.getByRole('button').count(), 6);
  } finally {
    release.resolve();
  }
  await sheet.getByText(/Showing the last loaded entries/).waitFor();
  assert.equal(await row.isVisible(), true);
  const retry = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/history',
  );
  await click('Reload history');
  assert.equal((await retry).status(), 200);
  await sheet.locator('.rights-menu[aria-busy="false"]').waitFor();
  assert.equal(await list.getByRole('button').count(), 6);
  assert.equal(await button('Reload history').count(), 0);
  await close();
});

test('empty Today, lost response, invalid receipt, intended second entry and a correction have independent durable counts', async (t) => {
  const { s, db, setup, page, click, button, close } = await daily(t);
  const timeline = () =>
    db
      .prepare(
        "SELECT id,created_at,log_date,pain_level,energy_level,sleep_hours,declined_json,cravings,mood,free_text,revision,event_id FROM daily_logs JOIN write_receipts ON daily_logs.id=write_receipts.source_id JOIN entry_sources ON daily_logs.id=entry_sources.source_id WHERE operation='log' ORDER BY daily_logs.rowid",
      )
      .all();
  const count = (n) => {
    for (const sql of [
      'SELECT count(*) AS n FROM daily_logs',
      "SELECT count(*) AS n FROM write_receipts WHERE operation='log'",
      "SELECT count(*) AS n FROM entry_sources WHERE kind='log'",
    ])
      assert.equal(db.prepare(sql).get().n, n);
  };
  assert.equal(setup.todayLog, null);
  assert.equal(setup.cycle, null);
  assert.deepEqual(setup.records, []);
  const today = page.locator('.today');
  assert.match(await today.innerText(), /Add your dates/);
  assert.doesNotMatch(
    await today.innerText(),
    /Check-in saved|glasses|phase|mood|lab result|Week [0-9]|Day [0-9]/i,
  );
  assert.equal(await page.locator('.ring-number,.ring-marker').count(), 0);
  count(0);
  await button('History').waitFor();
  await auditScreen(page, 'light', 'undated Today', { fold: 'empty' });
  await page.locator('.cycle-ring').click();
  await page.getByLabel('First day').waitFor();
  await click('Close');
  await click('Quick check-in');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  const pain = sheet.getByLabel('Pain right now', { exact: true });
  const day = await sheet.getByLabel(/Check-in date/).inputValue();
  assert.equal(day, new Date().toISOString().slice(0, 10));
  assert.equal(await pain.getAttribute('aria-valuetext'), 'Not recorded');
  await auditScreen(page, 'light', 'unanswered check-in');
  await click('Save check-in');
  await sheet.getByText(/Choose a value/).waitFor();
  count(0);
  await click('Record no pain');
  assert.equal(await pain.getAttribute('aria-valuetext'), '0 out of 10');
  await sheet.getByLabel('Sleep (h)').fill('0');
  await sheet.getByLabel('What are you craving?').fill('oranges');
  const note = randomUUID();
  await sheet.getByLabel('Notes', { exact: true }).fill(note);
  await sheet.getByText('Prefer not to say', { exact: true }).click();
  await sheet.getByText('Skip energy', { exact: true }).click();
  await auditScreen(page, 'light', 'check-in with declined question');
  let calls = 0;
  const sent = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/logs')) sent.push(r.postDataJSON());
  });
  s.effects.intercept = async (response, url) => {
    if (url.pathname !== '/api/logs') return response;
    calls++;
    if (calls === 1) {
      await response.arrayBuffer();
      throw new Error('Lost after commit');
    }
    if (calls === 2) {
      const json = await response.json();
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      return Response.json(
        { ...json, receipt: { ...json.receipt, clientEventId: randomUUID() } },
        { headers, status: response.status },
      );
    }
    return response;
  };
  await click('Save check-in');
  await button('Retry save').waitFor();
  count(1);
  assert.equal(await button('Done').count(), 0);
  await click('Retry save');
  await sheet.getByText(/verify the receipt/).waitFor();
  count(1);
  assert.equal(await button('Done').count(), 0);
  const reply = page.waitForResponse((r) => r.url().endsWith('/api/logs'));
  await click('Retry save');
  const { receipt } = await (await reply).json();
  assert.equal(receipt.replayed, true);
  assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
  assert.equal(sent[0].clientEventId, receipt.clientEventId);
  await sheet.getByText('Saved to your space.', { exact: false }).waitFor();
  await click('Done');
  await today.getByText(/Pain 0\/10 · 0 h sleep/).waitFor();
  await auditScreen(page, 'light', 'populated Today');
  count(1);
  const [row] = timeline();
  assert.equal(row.id, receipt.entryId);
  assert.equal(row.created_at, sent[0].occurredAt);
  assert.equal(row.event_id, sent[0].clientEventId);
  assert.equal(row.log_date, day);
  assert.equal(row.pain_level, 0);
  assert.equal(row.sleep_hours, 0);
  assert.equal(row.energy_level, null);
  assert.deepEqual(JSON.parse(row.declined_json), ['energy_level']);
  assert.equal(row.cravings, 'oranges');
  assert.equal(row.free_text, note);
  await click('Quick check-in');
  assert.equal(await pain.getAttribute('aria-valuetext'), 'Not recorded');
  assert.equal(await sheet.getByLabel('Notes', { exact: true }).inputValue(), '');
  assert.equal(await sheet.getByLabel('What are you craving?').inputValue(), '');
  assert.equal(await sheet.locator('input:checked').count(), 0);
  await sheet.getByText('Calm', { exact: true }).click();
  await button('Save check-in').dblclick();
  await click('Done');
  await today.getByText('Check-in saved · calm').waitFor();
  count(2);
  const next = timeline()[1];
  assert.equal(next.mood, 'calm');
  assert.equal(next.pain_level, null);
  assert.equal(next.sleep_hours, null);
  assert.notEqual(next.id, row.id);
  assert.notEqual(next.event_id, row.event_id);
  await click('History');
  await page.locator('dialog .rights-menu button', { hasText: note }).click();
  const history = page.getByRole('dialog', { name: 'History' });
  await history.getByText('0/10', { exact: true }).waitFor();
  await history.getByText('Prefer not to say', { exact: true }).waitFor();
  await click('Edit entry');
  await history.getByLabel('What are you craving?').fill('');
  await history.locator('.declined summary').click();
  await history.getByText('Skip energy', { exact: true }).click();
  await history.getByLabel('Energy out of 5').fill('4');
  await click('Review changes');
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().includes('/api/history/log/'),
  );
  await click('Save correction');
  assert.equal((await saved).status(), 200);
  count(2);
  const [edited, untouched] = timeline();
  assert.equal(edited.revision, 2);
  assert.equal(edited.energy_level, 4);
  assert.equal(edited.cravings, null);
  assert.deepEqual(JSON.parse(edited.declined_json), []);
  assert.deepEqual(untouched, next);
  await close();
});
