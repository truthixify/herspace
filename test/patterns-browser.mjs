import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { addDays } from '../src/domain/dates.ts';

test('trace each rating to its entry, revise, pin, dismiss and restore from History and Care', async (t) => {
  const { click, page, button, a, close } = await daily(t);
  await click('History');
  await click('Patterns');
  await page.getByText(/No matching observations to compare/).waitFor();
  await auditScreen(page, 'light', 'empty patterns');
  await click('Add a check-in');
  await page.getByRole('dialog', { name: 'Quick check-in' }).waitFor();
  await click('Close');
  const peer = a.client('android');
  const write = async (helped, notes) => {
    const started = await peer.captured('relief/sessions', {
      action: 'start',
      activity_id: 'slow-breath',
    });
    assert.equal(started.status, 200);
    const result = await peer.captured('relief/sessions', {
      action: 'complete',
      id: started.body.session.id,
      helped,
      notes,
      revision: 1,
    });
    assert.equal(result.status, 200);
    return result.body.session.id;
  };
  const positive = await write(1, 'First response');
  await click('Care');
  await click('Review my patterns');
  await page.getByText(/Recorded once/).waitFor();
  await click('Review entries (1)');
  assert.equal(await button('Pin summary').count(), 0);
  const negative = await write(-1, 'Second response'),
    missing = await write(null, 'No answer');
  await page.getByText(/1 of 2 rated sessions/).waitFor();
  const card = page.locator('article.pattern').filter({ hasText: 'One minute to breathe' });
  await card.getByText('1 unanswered · 0 excluded').waitFor();
  const reveal = async () => {
    const review = card.getByRole('button', { name: 'Review entries (3)' });
    await card.getByRole('button', { name: /Review entries \(3\)|Hide entries/ }).waitFor();
    if (await review.count()) await review.click();
    await card.getByRole('button', { name: 'Hide entries' }).waitFor();
  };
  await reveal();
  await auditScreen(page, 'light', 'mixed care feedback');
  for (const [id, mark, content] of [
    [positive, 'Yes', 'First response'],
    [missing, 'No rating', 'No answer'],
    [negative, 'No', 'Second response'],
  ]) {
    const link = card
      .locator('.pattern-source')
      .filter({ has: page.locator('strong', { hasText: new RegExp('· ' + mark + '$') }) });
    const hit = page.waitForResponse((r) => r.url().endsWith('/api/history/care/' + id));
    await link.click();
    assert.equal((await hit).status(), 200);
    await page.getByText(content, { exact: true }).waitFor();
    if (id === negative) {
      await click('Edit entry');
      await page.getByLabel('How did it feel?').selectOption('1');
      await click('Review changes');
      await click('Save correction');
      await page.getByText(/Correction saved/).waitFor();
    }
    await click('Back to patterns');
    await reveal();
  }
  await card.getByText(/2 of 2 rated sessions/).waitFor();
  await click('Pin summary');
  await card.getByText(/Pinned · Care feedback/).waitFor();
  assert.equal((await peer.send('patterns')).body.items[0].pinned, true);
  await reveal();
  await click('Dismiss');
  await click('Review dismissed (1)');
  await reveal();
  await click('Restore summary');
  await card.getByText(/2 of 2 rated sessions/).waitFor();
  await click('Close');
  await close();
});

test('a recorded period is separate from estimates. Date limits narrow the evidence and a second client invalidates it', async (t) => {
  const { click, page, a, setup, close } = await daily(
    t,
    { goal: 'cycle' },
    { width: 320, height: 780 },
  );
  const day = (n) => addDays(setup.date, n);
  const period = await a.web.captured('periods', {
    start_date: day(-4),
    end_date: day(-2),
    flow_intensity: 'light',
  });
  assert.equal(period.status, 200);
  for (const n of [-4, -3, -1]) {
    assert.equal(
      (await a.web.captured('logs', { log_date: day(n), symptoms: ['cramps'] })).status,
      200,
    );
  }
  await click('History');
  await click('Patterns');
  await page.getByText(/3 of 3 check-ins/).waitFor();
  await page.getByText('Filter by date or period').click();
  await page
    .getByRole('combobox', { name: 'Recorded period', exact: true })
    .selectOption(period.body.period.id);
  await click('Apply dates');
  await page.getByText(/2 of 2 check-ins/).waitFor();
  await click('Review entries (2)');
  await auditScreen(page, 'light', 'review period selection');
  await page.getByRole('button', { name: /Period starting/ }).click();
  await page
    .getByText('Light', { exact: true })
    .or(page.getByText('light', { exact: true }))
    .first()
    .waitFor();
  await click('Back to patterns');
  await page.getByText('Change dates or period').click();
  await page.getByLabel('Through', { exact: true }).fill(day(-4));
  await click('Apply dates');
  await page.getByText(/Recorded once/).waitFor();
  await click('Clear dates');
  await page.getByText(/3 of 3 check-ins/).waitFor();
  assert.equal((await a.client('ios').captured('pregnancies', {})).status, 200);
  await page.getByText(/No matching observations to compare/).waitFor();
  assert.equal(await page.locator('article.pattern').count(), 0);
  await close();
});

test('patterns count past the first page and expose every comparison source without displaying all at once', async (t) => {
  const { click, page, a, setup, close } = await daily(
    t,
    { goal: 'cycle' },
    { width: 390, height: 844 },
  );
  for (let n = 0; n < 22; n++) {
    const body = {
      symptoms: n === 20 ? ['fatigue'] : ['cramps'],
      log_date: addDays(setup.date, -n),
    };
    assert.equal((await a.web.captured('logs', body)).status, 200);
  }
  await click('History');
  await click('Patterns');
  await page.getByText(/21 of 22 check-ins/).waitFor();
  const card = page.locator('article.pattern').filter({ hasText: 'Cramps' });
  await card.getByRole('button', { name: 'Review entries (22)' }).click();
  await card.getByText('Showing 20 of 22 entries').waitFor();
  assert.equal(await card.locator('.pattern-source').count(), 20);
  await click('More entries');
  await card.getByText('Showing 22 of 22 entries').waitFor();
  assert.equal(await card.locator('.pattern-source').count(), 22);
  await card.getByRole('button', { name: /Other selections/ }).click();
  await page.getByText('fatigue', { exact: true }).first().waitFor();
  await close();
});
