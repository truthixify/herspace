import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily } from './daily-harness.mjs';
import { attachModel, select } from './model-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('review the downstream before approval and keep verified calendar and history actions across a reload', async (t) => {
  const {
    page,
    click,
    button,
    prepared: v,
    close,
  } = await daily(t, undefined, { width: 320, height: 760 }, ({ s, a }) =>
    attachModel(t, s, a, 'openrouter', false),
  );
  await click('Account & privacy');
  await click('Sharing choices');
  await page.getByRole('button', { name: /Assist with replies/ }).click();
  await page.getByText('OpenRouter via reviewed · terms v1', { exact: true }).waitFor();
  await page.getByText(v.role.model, { exact: true }).waitFor();
  await page.getByText(v.role.retention, { exact: true }).waitFor();
  assert.deepEqual(v.calls(), []);
  await auditScreen(page, 'light', 'Review one downstream recipient');
  await click('Approve');
  assert.deepEqual(v.calls(), []);
  await click('Allow this use');
  await button('Disconnect OpenRouter via reviewed').waitFor();
  await page.reload();
  await click('Homegirl');
  const ask = async (text) => {
    await page.getByLabel('Your message').fill(text);
    await click('Send message');
  };
  const assisted = 'Assisted by OpenRouter via reviewed · ' + v.role.model;
  const labels = page.getByText(assisted, { exact: true });
  v.answer(select('calendar', 'listen'));
  await ask('Where am I in my cycle?');
  await page.locator('.assistance summary').first().click();
  await labels.waitFor();
  await click('Open calendar');
  await page.locator('.history-calendar .calendar-days').waitFor();
  assert.equal(await button('Calendar').getAttribute('aria-pressed'), 'true');
  const id = await v.outcome();
  v.answer(select('history', 'plan'));
  await page.reload();
  await click('Homegirl');
  await ask('What helped my cramps last time?');
  await page.locator('.assistance summary').nth(1).click();
  await labels.nth(1).waitFor();
  await page.getByText(/4 before and 2 after/).waitFor();
  assert.equal(await button('Open calendar').count(), 1);
  await click('Use evening dark theme');
  await auditScreen(page, 'dark', 'Applied model choice and local history evidence');
  await page.reload();
  await click('Homegirl');
  await page.locator('.assistance summary').nth(1).click();
  await labels.nth(1).waitFor();
  await page.getByRole('group', { name: 'History evidence' }).getByRole('button').click();
  await page
    .getByRole('dialog', { name: 'History' })
    .getByText('For cramps. Private observation.', { exact: true })
    .waitFor();
  assert.equal(v.calls().length, 2);
  assert.equal(JSON.stringify(v.calls()).includes(id), false);
  await close();
});
test('Homegirl labels declined, unavailable and rejected choices separately and never renders provider text', async (t) => {
  const {
    page,
    click,
    prepared: v,
    close,
  } = await daily(t, undefined, { width: 390, height: 800 }, ({ s, a }) =>
    attachModel(t, s, a, 'anthropic', false),
  );
  await click('Homegirl');
  const ask = async (label) => {
    const details = page.locator('.assistance');
    const previous = await details.count();
    await page.getByLabel('Your message').fill('Please listen');
    await click('Send message');
    const summary = details.nth(previous).locator('summary');
    await summary.waitFor();
    assert.equal(
      await page.getByText('Built-in reply · ' + label, { exact: true }).isVisible(),
      false,
    );
    await summary.click();
    await page.getByText('Built-in reply · ' + label, { exact: true }).waitFor();
    await summary.click();
    assert.equal(await page.locator('.assistance[open]').count(), 0);
    assert.equal(await page.getByText(/Assisted by|Injected text/).count(), 0);
  };
  await ask('Model assistance off');
  assert.equal(v.calls().length, 0);
  await v.allow(true);
  v.answer('Injected text');
  await ask('Couldn’t verify a model response');
  v.answer(select('listen', 'listen'), {}, { status: 503 });
  await ask('Model unavailable');
  assert.equal(v.calls().length, 2);
  await auditScreen(page, 'light', 'Built-in replies after unavailable assistance');
  await close();
});
