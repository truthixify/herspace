import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { addDays } from '../src/domain/dates.ts';

test('connected clients keep undated pregnancy, changes, pause, quiet and opt-in recovery in the right timeline', async (t) => {
  const first = await daily(t, { goal: 'pregnancy' });
  const { open, setup, a, page, click, button } = first;
  const second = await open(a.client('web'));
  const view = second.page;
  const ring = view.locator('.ring-phase');
  const card = view.locator('.care-feature');
  const day = (n) => addDays(setup.date, n);
  const ready = (caption) => ring.filter({ hasText: caption }).waitFor();
  const settings = page.getByRole('region', { name: 'Tracking settings' });
  const tracking = async (label, next, choose, save = 'Save changes') => {
    await click(label);
    const form = page.getByRole('dialog', { name: label });
    if (choose) await choose(form);
    const reply = page.waitForResponse(
      (r) =>
        r.url().includes('/api/pregnancies') && ['POST', 'PATCH'].includes(r.request().method()),
    );
    const remote = view.waitForResponse(
      async (r) =>
        r.url().endsWith('/api/state') &&
        r.status() === 200 &&
        (await r.json()).trackingStatus === next,
    );
    await click(save);
    const response = await reply;
    assert.equal(response.status(), 200);
    const state = await response.json();
    assert.equal(state.trackingStatus, next);
    await form.waitFor({ state: 'hidden' });
    const observed = await (await remote).json();
    assert.equal(observed.episodeId, state.episodeId);
    assert.deepEqual(observed.suggestions, state.suggestions);
    assert.deepEqual(observed.reminderSchedule.items, state.reminderSchedule.items);
    return state;
  };
  assert.equal(setup.trackingStatus, 'undated');
  assert.equal(await view.locator('.ring-number').count(), 0);
  await click('Vault');
  await settings.getByText(/Add dates whenever/).waitFor();
  await button('Log a movement').dblclick();
  await settings.getByText('1 movement today').waitFor();
  await settings.getByText('Saved to your space.').waitFor();
  assert.equal((await a.web.send('history?kind=movement')).body.items.length, 1);
  await auditScreen(page, 'light', 'undated movement');
  const date = (value) => (form) => form.getByLabel('Due date, if known').fill(value);
  await tracking('Update dates', 'active', date(day(154)));
  await view.locator('.ring-number', { hasText: 'Week 18' }).waitFor();
  assert.doesNotMatch(
    await view.locator('.today').innerText(),
    /sweet potato|size of|congratulations/i,
  );
  await settings.getByText(/Weekly guidance is off/).waitFor();
  const late = await tracking('Update dates', 'beyond-range', date(day(-59)));
  assert.equal(late.episode.outcome, null);
  await ready('Review dates');
  assert.equal(await card.count(), 0);
  assert.equal(await button('Log a movement').count(), 0);
  await tracking('Update dates', 'active', date(day(140)));
  const enabled = await tracking('Reminder choices', 'active', async (form) => {
    await form.getByLabel('Allow reminders in HerSpace').check();
    await form.getByLabel('Include prenatal reminders').check();
  });
  assert.ok(enabled.reminderSchedule.items.some((row) => row.kind === 'prenatal_vitamin'));
  const paused = await tracking('Pause updates', 'paused', undefined, 'Confirm pause');
  await ready('Updates paused');
  assert.equal(await card.count(), 0);
  assert.equal(await view.locator('.ring-number').count(), 0);
  assert.equal(await button('Log a movement').count(), 0);
  assert.deepEqual(paused.reminderSchedule.items, []);
  await auditScreen(view, 'light', 'paused Today');
  const resumed = await tracking('Resume updates', 'active');
  assert.equal(resumed.remindersEnabled, false);
  const stopped = await tracking('Stop tracking', 'quiet', undefined, 'End this timeline');
  assert.equal(stopped.episode.outcome, null);
  assert.equal(stopped.episode.end_date, null);
  await ready('Your space');
  assert.equal(await card.count(), 0);
  assert.doesNotMatch(
    await view.locator('.today').innerText(),
    /congratulat|birth|postpartum|week [0-9]|movement/i,
  );
  const recovery = await tracking('Choose support', 'recovery', (form) =>
    form.getByLabel(/What would feel/).selectOption('recovery'),
  );
  await ready('Recovery');
  assert.equal(recovery.episode.outcome, null);
  assert.equal(recovery.remindersEnabled, false);
  assert.equal(recovery.cycle, null);
  await settings.getByText(/note to your clinician/).waitFor();
  const another = await tracking(
    'Start pregnancy tracking',
    'undated',
    undefined,
    'Start this timeline',
  );
  assert.notEqual(another.episodeId, setup.episodeId);
  await settings.getByText('0 movements today').waitFor();
  assert.equal(
    (await a.web.send('history?kind=movement&episodeId=' + setup.episodeId)).body.items.length,
    1,
  );
  await first.close();
  await second.close();
});
