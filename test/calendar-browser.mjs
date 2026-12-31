import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isolatedInstall } from './installed-harness.mjs';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { addDays } from '../src/domain/dates.ts';

const stamp = (date) =>
  new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
const response = (page, method, part) =>
  page.waitForResponse((r) => r.request().method() === method && r.url().includes('/api/' + part));
test('select an empty day, add through the calendar and distinguish entries, estimates and planned reminders', async (t) => {
  const { page, click, button, setup, close, a, s } = await daily(t);
  const day = setup.date;
  await click('History');
  await click('Calendar');
  const pick = (n) => button(stamp(day) + ' · ' + n + (n === 1 ? ' entry' : ' entries'));
  await pick(0).click();
  await page.getByText('No matching observations recorded.').waitFor();
  assert.equal(await page.locator('[data-estimate]').count(), 0);
  await auditScreen(page, 'light', 'undated calendar');
  await click('Check in for this day');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  assert.equal(await sheet.getByLabel(/Check-in date/).inputValue(), day);
  await sheet.getByText('Calm', { exact: true }).click();
  await click('Save check-in');
  await click('Done');
  await pick(1).waitFor();
  await click('Add a period here');
  assert.equal(await page.getByLabel('First day').inputValue(), day);
  const flow = page.getByRole('combobox', { name: 'Flow', exact: true });
  assert.equal(await flow.inputValue(), '');
  await click('Save period');
  assert.equal((await a.web.send('history?kind=period')).body.items.length, 0);
  await flow.selectOption('light');
  await page.getByLabel('Period notes').fill(randomUUID());
  let interrupt = true;
  s.effects.intercept = async (response, url) => {
    if (!interrupt || url.pathname !== '/api/periods') return response;
    interrupt = false;
    const json = await response.json();
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return Response.json({ ...json, receipt: null }, { headers, status: response.status });
  };
  await click('Save period');
  await page.getByText(/verify the receipt/).waitFor();
  const recovered = response(page, 'POST', 'periods');
  await click('Save period');
  assert.equal((await (await recovered).json()).receipt.replayed, true);
  await page.locator('.ring-number').waitFor();
  await click('History');
  await click('Calendar');
  await pick(2).waitFor();
  await page.getByText(/Only one period start is recorded/).waitFor();
  const next = addDays(day, 28);
  if (next.slice(0, 7) !== day.slice(0, 7)) await click('Next month');
  const estimate = button(stamp(next) + ' · 0 entries');
  assert.equal(await estimate.getAttribute('data-estimate'), 'true');
  await estimate.click();
  await page.getByText(/Estimated period start\. The date/).waitFor();
  assert.equal(await button('Check in for this day').count(), 0);
  await auditScreen(page, 'light', 'period estimate calendar');
  await page.locator('.history-effect summary', { hasText: 'Upcoming reminders' }).click();
  const plan = (await a.web.send('state')).body.reminderSchedule;
  assert.ok(plan.items.length);
  await page.getByText(/Delivery depends on your device/).waitFor();
  await close();
});
test('conflicting cycle corrections support comparison, reapplying just changed fields, retry and read-only prior versions', async (t) => {
  const first = await daily(t);
  const { a, page, click, setup, open } = first;
  const day = (n) => addDays(setup.date, n);
  const saved = async (n) => {
    const r = await a.web.captured('periods', { start_date: day(n), flow_intensity: 'light' });
    assert.equal(r.status, 200);
    return r.body.period;
  };
  await saved(-82);
  await saved(-57);
  const last = await saved(-23);
  const brief = await a.web.send('vault/visit-brief', { body: { saveToBox: false } });
  assert.equal(brief.status, 200);
  await page.reload();
  await first.button('History').waitFor();
  const other = await open(a.client('web'));
  async function edit(c, next) {
    await c.click('History');
    await c.page.getByText(/Recorded intervals range from 25 to 34/).waitFor();
    await c.page
      .locator('dialog .rights-menu button', { hasText: 'Period · ' + stamp(last.start_date) })
      .click();
    await c.click('Edit entry');
    await c.page.getByLabel('First day').fill(day(next));
  }
  await edit(first, -25);
  await edit(other, -24);
  const note = randomUUID();
  await page.getByLabel('Notes', { exact: true }).fill(note);
  await click('Review changes');
  await other.click('Review changes');
  await click('Save correction');
  await page.getByText(/Correction saved/).waitFor();
  const changes = page.locator('.history-pane [role=status]').first();
  for (const label of [
    'Next estimate',
    'Removed · Period preparation',
    'Planned · Period preparation',
    'brief needs a new version',
  ])
    assert.ok((await changes.innerText()).includes(label), label);
  await page
    .getByText(/brief is out of date/)
    .first()
    .waitFor();
  await other.click('Save correction');
  await other.page.getByText(/This entry changed while/).waitFor();
  assert.equal(await other.page.getByLabel('First day').inputValue(), day(-24));
  await other.page.getByText(note, { exact: true }).waitFor();
  await auditScreen(other.page, 'light', 'conflict comparison');
  await other.click('Use saved version');
  await other.click('Resume my changes');
  assert.equal(await other.page.getByLabel('First day').inputValue(), day(-24));
  assert.equal(await other.page.getByLabel('Notes', { exact: true }).inputValue(), note);
  const third = await a.web.send('history/period/' + last.id, {
    method: 'PATCH',
    body: { flow_intensity: 'heavy' },
    headers: { 'If-Match': '"2"' },
  });
  assert.equal(third.status, 200);
  await other.click('Review changes');
  await other.click('Save correction');
  await other.click('Review my edits on this version');
  assert.equal(await other.page.getByLabel('First day').inputValue(), day(-24));
  assert.equal(await other.page.locator('select[name=flow_intensity]').inputValue(), 'heavy');
  await other.click('Review changes');
  const accepted = response(other.page, 'PATCH', 'history/period/');
  await other.click('Save correction');
  const reply = await accepted;
  assert.equal(reply.status(), 200);
  assert.deepEqual(reply.request().postDataJSON(), { start_date: day(-24) });
  const item = (await reply.json()).item;
  assert.equal(item.revision, 4);
  assert.equal(item.value.notes, note);
  assert.equal(item.value.flow_intensity, 'heavy');
  assert.equal(item.localDate, day(-24));
  await other.click('View version 3');
  await other.page.getByText('Earlier version 3').waitFor();
  await other.click('View version 2');
  const old = other.page.getByRole('region', { name: 'Version history' });
  await old.getByText(stamp(day(-25))).waitFor();
  await old.getByText('light', { exact: true }).waitFor();
  await other.click('View version 1');
  await old.getByText(stamp(day(-23))).waitFor();
  await other.click('Hide earlier version');
  assert.equal((await a.web.send('history/period/' + last.id)).body.revision, 4);
  await first.close();
  await other.close();
});

test('the period form warns before a network request and keeps help visible through a failed save', async (t) => {
  const { page, click, context, close } = await daily(t);
  await page.locator('.cycle-ring').click();
  const sheet = page.getByRole('dialog', { name: 'Your cycle' });
  await context.setOffline(true);
  await sheet.getByRole('combobox', { name: 'Flow' }).selectOption('heavy');
  const guard = sheet.getByRole('region', { name: 'Urgent guidance' });
  await guard.waitFor();
  assert.match(await guard.innerText(), /emergency services/);
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/periods'));
  await click('Save period');
  await failed;
  assert.equal(await guard.isVisible(), true);
  await click('Close');
  await page.locator('.priority-care .urgent[role=alert]').waitFor();
  assert.equal(await page.locator('.care-feature').count(), 0);
  await close();
});

test('a delayed current answer hides planned period dates and correction estimates without hiding earlier periods or general reminders', async (t) => {
  const { page, click, a, button, app } = await isolatedInstall(t, 'android', { goal: 'cycle' });
  const day = (await a.web.send('state')).body.date;
  const start = addDays(day, -22);
  const first = await a.web.captured('periods', { start_date: start, flow_intensity: 'light' });
  assert.equal(first.status, 200);
  const state = (await a.web.send('state')).body;
  assert.ok(state.reminderSchedule.items.some((r) => r.kind === 'period_upcoming'));
  const common = state.reminderSchedule.items.filter((r) => r.kind !== 'period_upcoming');
  assert.ok(common.length > 0);
  await page.reload();
  await page.locator('.ring-number').filter({ hasText: '23' }).waitFor();
  await page.route('**/api/logs', (r) => r.abort('connectionfailed'));
  await click('Quick check-in');
  await page.locator('select[name=pregnancy_context]').selectOption('current');
  await click('Save check-in');
  await click('Done');
  await page.getByText('1 pending · Waiting for connection').waitFor();
  await click('History');
  const item = page.locator('dialog .rights-menu button', { hasText: 'Period · ' + stamp(start) });
  await item.waitFor();
  await page.getByText('Upcoming reminders', { exact: true }).click();
  const upcoming = page.locator('dialog .calendar-info');
  const oldSchedule = await upcoming.innerText();
  assert.doesNotMatch(oldSchedule, /Period preparation/);
  assert.equal(await upcoming.locator('p').count(), common.length);
  await click('Calendar');
  assert.equal(await page.locator('[data-estimate]').count(), 0);
  assert.equal(await button('Add a period here').count(), 0);
  await click('List');
  await item.click();
  await click('Edit entry');
  const changed = addDays(start, -1);
  await page.getByLabel('First day').fill(changed);
  await click('Review changes');
  await click('Save correction');
  await page.getByText(/Correction saved/).waitFor();
  assert.doesNotMatch(
    await page.locator('.history-pane').innerText(),
    /Period preparation|Next estimate|estimated day/i,
  );
  assert.equal((await a.web.send('history?kind=period')).body.items[0].value.start_date, changed);
  assert.equal(JSON.parse(app.file).items.length, 1);
  assert.deepEqual(app.errors, []);
});

for (const kind of ['log', 'period', 'resumed period']) {
  test('delayed maternal screening survives saving a ' + kind + ' with new spotting', async (t) => {
    const { a, app, page, click } = await isolatedInstall(t, 'android', { goal: 'cycle' });
    const day = (await a.web.send('state')).body.date;
    const start = addDays(day, -25);
    const note = 'A walk this afternoon';
    const created =
      kind === 'log'
        ? await a.web.captured('logs', { free_text: note })
        : await a.web.captured('periods', { start_date: start, flow_intensity: 'light' });
    assert.equal(created.status, 200);
    await page.reload();
    await page.getByRole('button', { name: 'Quick check-in' }).first().waitFor();
    await page.route('**/api/logs', (r) => r.abort('connectionfailed'));
    await click('Quick check-in');
    await page
      .locator('select[name=pregnancy_context]')
      .selectOption(kind === 'resumed period' ? 'recent' : 'uncertain');
    await click('Save check-in');
    await click('Done');
    await page.getByText('1 pending · Waiting for connection').waitFor();
    let saved;
    if (kind === 'resumed period') {
      await page.locator('.cycle-ring').click();
      await page.getByRole('combobox', { name: 'Flow', exact: true }).selectOption('spotting');
      await page.getByRole('region', { name: 'Urgent guidance' }).first().waitFor();
      saved = response(page, 'POST', 'periods');
      await click('Save period');
    } else {
      await click('History');
      await page
        .locator('dialog .rights-menu button', {
          hasText: kind === 'log' ? note : 'Period · ' + stamp(start),
        })
        .click();
      await click('Edit entry');
      await page.getByLabel('Notes', { exact: true }).fill('I am spotting');
      await click('Review changes');
      await page.getByText('Please get urgent help now', { exact: true }).first().waitFor();
      saved = response(page, 'PATCH', 'history/' + kind + '/');
      await click('Save correction');
    }
    const reply = await saved;
    assert.equal(reply.status(), 200);
    const result = await reply.json();
    assert.equal(result.safety.level, 'urgent');
    assert.equal(result.safety.guidance, 'maternity');
    if (kind !== 'resumed period') assert.equal(result.memoryStatus, 'off');
    const state = (await a.web.send('state')).body;
    assert.equal(state.safetyNotice.action, 'maternity');
    assert.equal(state.episode, null);
    assert.equal(state.currentOrRecentPregnancy, false);
    assert.equal(state.cycleEnabled, true);
    if (kind === 'log') {
      assert.equal(state.todayLog.pregnancy_context, null);
      assert.equal(state.todayLog.free_text, 'I am spotting');
    } else assert.equal(state.todayLog, null);
    assert.equal(JSON.parse(app.file).items.length, 1);
    assert.deepEqual(app.errors, []);
  });
}

test('a period correction shows guidance on the flow choice even offline before review or a valid date', async (t) => {
  const { a, app, page, click, context } = await isolatedInstall(t, 'ios', { goal: 'cycle' });
  const day = (await a.web.send('state')).body.date;
  const start = addDays(day, -27);
  const first = await a.web.captured('periods', { start_date: start, flow_intensity: 'light' });
  assert.equal(first.status, 200);
  assert.equal((await a.web.captured('logs', { pregnancy_context: 'recent' })).status, 200);
  await page.reload();
  await click('History');
  await page.locator('dialog .rights-menu button', { hasText: 'Period · ' + stamp(start) }).click();
  await click('Edit entry');
  await page.getByLabel('First day').fill('');
  await context.setOffline(true);
  await page.locator('select[name=flow_intensity]').selectOption('spotting');
  const help = page.getByRole('region', { name: 'Urgent guidance' }).first();
  await help.waitFor();
  assert.match(await help.innerText(), /maternity unit/);
  assert.equal((await a.web.send('history/period/' + first.body.period.id)).body.revision, 1);
  assert.equal((await a.web.send('state')).body.safetyNotice, null);
  assert.deepEqual(app.errors, []);
});
