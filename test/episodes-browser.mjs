import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { addDays, localTime } from '../src/domain/dates.ts';
import { untilValue } from './index-harness.mjs';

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

test('current, past-year and uncertain answers control different check-in choices without losing the draft', async (t) => {
  const { click, page, db, close } = await daily(t, { goal: 'cycle' }, { width: 320, height: 740 });
  await click('Quick check-in');
  const form = page.getByRole('dialog', { name: 'Quick check-in' });
  const select = form.locator('select[name=pregnancy_context]');
  const movement = form.getByLabel('Reduced fetal movement', { exact: true });
  const warning = form.getByRole('region', { name: 'Urgent guidance' });
  const notes = form.getByLabel('Notes', { exact: true });
  assert.equal(await movement.count(), 0);
  await notes.fill('A slow walk');
  await select.selectOption('recent');
  assert.equal(await movement.count(), 0);
  assert.equal(await form.getByLabel('Fluid leakage').count(), 0);
  assert.equal(await form.getByLabel('Vision changes').count(), 1);
  const controls = await form.locator('.chips input').evaluateAll((inputs) =>
    inputs.map((input) => {
      const box = input.getBoundingClientRect();
      const label = input.closest('label').getBoundingClientRect();
      return {
        matches: box.width === label.width && box.height === label.height,
        height: box.height,
      };
    }),
  );
  assert.ok(controls.length > 8 && controls.every((c) => c.matches && c.height >= 44));
  await auditScreen(page, 'light', 'Recent pregnancy check-in');
  await select.selectOption('uncertain');
  assert.equal(await movement.count(), 0);
  await select.selectOption('current');
  await form.getByText('Reduced fetal movement', { exact: true }).waitFor();
  await click('Close');
  await click('Resume check-in');
  assert.equal(await select.inputValue(), 'current');
  assert.equal(await notes.inputValue(), 'A slow walk');
  await select.selectOption('recent');
  assert.equal(await movement.count(), 0);
  await form.getByText('Severe headache', { exact: true }).click();
  await warning.waitFor();
  assert.equal(db.prepare('SELECT count(*) n FROM daily_logs').get().n, 0);
  await click('Save check-in');
  await form.getByText(/Saved to your space/).waitFor();
  const log = db.prepare('SELECT pregnancy_context,symptoms_json FROM daily_logs').get();
  assert.equal(log.pregnancy_context, 'recent');
  assert.deepEqual(JSON.parse(log.symptoms_json), ['severe_headache']);
  assert.equal(db.prepare('SELECT count(*) n FROM pregnancies').get().n, 0);
  await close();
});

test('recent pregnancy remains distinct from an ongoing episode when periods resume on another device', async (t) => {
  const { a, click, button, page, setup, close } = await daily(t, { goal: 'pregnancy' });
  const phone = a.client('android');
  const change = async (state, action, extra = {}) => {
    const r = await phone.send('pregnancies/' + state.episode.id, {
      method: 'PATCH',
      headers: { 'If-Match': '"' + state.episode.revision + '"' },
      body: { action, ...extra },
    });
    assert.equal(r.status, 200);
    return r.body;
  };
  const ended = await change(setup, 'end');
  const cycles = await change(ended, 'cycle', { reminders: true });
  const period = await phone.captured('periods', {
    start_date: cycles.date,
    flow_intensity: 'medium',
  });
  assert.equal(period.status, 200);
  await page.locator('.ring-number').filter({ hasText: '1' }).waitFor();
  await click('Quick check-in');
  const form = page.getByRole('dialog', { name: 'Quick check-in' });
  assert.equal(await form.getByLabel('Reduced fetal movement').count(), 0);
  assert.equal(await form.getByLabel('Fluid leakage').count(), 0);
  assert.equal(await form.getByLabel('Vision changes').count(), 1);
  assert.equal(await form.getByLabel('Spotting').count(), 1);
  await click('Close');
  await click('Vault');
  assert.equal(await button('Log a movement').count(), 0);
  assert.equal(await button('Start pregnancy tracking').count(), 1);
  await close();
});

test('wellbeing stays free of cycle and fetal prompts until a deliberate change of preference', async (t) => {
  const { a, click, page, button, setup, close } = await daily(t, { goal: 'wellbeing' });
  assert.equal(setup.trackingStatus, 'wellbeing');
  assert.equal(setup.cycleEnabled, false);
  await page.locator('.ring-phase').filter({ hasText: 'Everyday wellbeing' }).waitFor();
  assert.doesNotMatch(
    await page.locator('.today').innerText(),
    /fertile|log your period|trimester|period expected|pregnancy week/i,
  );
  await click('Quick check-in');
  const check = page.getByRole('dialog', { name: 'Quick check-in' });
  assert.equal(await check.getByLabel('Reduced fetal movement').count(), 0);
  await check.getByText('Spotting', { exact: true }).click();
  assert.equal(await check.locator('select[name=pregnancy_context]').inputValue(), '');
  await click('Save check-in');
  await click('Done');
  await click('Vault');
  await click('Your preferences');
  const form = page.getByRole('dialog', { name: 'Your preferences' });
  assert.equal(await form.getByLabel('Cycle length (days)').count(), 0);
  await form.getByLabel('Tracking preference').selectOption('cycle');
  await form.getByLabel('Cycle length (days)').waitFor();
  await click('Save preferences');
  await form.waitFor({ state: 'hidden' });
  await click('Today');
  await page.locator('.ring-phase').filter({ hasText: 'Add your dates' }).waitFor();
  const after = (await a.web.send('state')).body;
  assert.equal(after.cycleEnabled, true);
  assert.equal(after.cycle, null);
  assert.equal(after.profile.last_period_start, null);
  assert.equal(after.episode, null);
  assert.deepEqual(after.todayLog.symptoms_json, ['spotting']);
  assert.equal(await button('Quick check-in').count(), 1);
  await close();
});

test('an explicit check-in can pause estimates, and only a confirmed preference restarts them', async (t) => {
  const { click, page, a, close } = await daily(t, { goal: 'cycle' });
  await click('Quick check-in');
  const check = page.getByRole('dialog', { name: 'Quick check-in' });
  await check.locator('select[name=pregnancy_context]').selectOption('uncertain');
  await check.getByLabel('Notes', { exact: true }).fill('A quiet afternoon');
  await click('Save check-in');
  await click('Done');
  await page.locator('.ring-phase').filter({ hasText: 'Estimates paused' }).waitFor();
  const state = async () => (await a.web.send('state')).body;
  const first = await state();
  assert.equal(first.episode, null);
  assert.ok(first.profile.cycle_hold);
  await click('Vault');
  await click('Your preferences');
  const form = page.getByRole('dialog', { name: 'Your preferences' });
  const resume = form.getByLabel('Resume cycle estimates and any enabled period reminders');
  assert.equal(await resume.isChecked(), false);
  assert.equal(await form.getByLabel('Cycle length (days)').count(), 0);
  await click('Save preferences');
  await form.waitFor({ state: 'hidden' });
  assert.equal((await state()).profile.cycle_hold, first.profile.cycle_hold);
  await click('Your preferences');
  await resume.check();
  await form.getByLabel('Cycle length (days)').waitFor();
  await click('Save preferences');
  await form.waitFor({ state: 'hidden' });
  await click('Today');
  await page.locator('.ring-phase').filter({ hasText: 'Add your dates' }).waitFor();
  const after = await state();
  assert.equal(after.cycleEnabled, true);
  assert.equal(after.profile.cycle_hold, null);
  assert.equal(after.todayLog.pregnancy_context, 'uncertain');
  assert.equal(after.episode, null);
  await close();
});

test('a tracking event followed by a failed read covers old estimates and keeps a draft through retry', async (t) => {
  const { page, setup, click, button, a, close } = await daily(t, {
    goal: 'cycle',
    timeZone: 'UTC',
    period: { date: new Date().toISOString().slice(0, 10), flow: 'light' },
  });
  const next = setup.cycle.nextPeriodDate;
  await click('Homegirl');
  const input = page.getByLabel('Your message');
  await input.fill('When is my next period?');
  await click('Send message');
  const estimate = page.locator('.reply > p').filter({ hasText: next });
  await estimate.waitFor();
  await input.fill('Question to keep');
  await page.route('**/api/state', (route) => route.abort('connectionfailed'));
  const other = a.client('ios');
  assert.equal((await other.captured('pregnancies', {})).status, 200);
  await button('Try again').waitFor();
  assert.equal(await estimate.count(), 0);
  assert.equal(await input.inputValue(), 'Question to keep');
  assert.ok(await button('Send message').isDisabled());
  await click('Get urgent help');
  await page.getByRole('dialog', { name: 'Get urgent help' }).waitFor();
  await click('Close');
  await click('Today');
  assert.equal(await page.locator('.ring-number').count(), 0);
  await page
    .getByText(/Tracking changed/)
    .first()
    .waitFor();
  await page.unroute('**/api/state');
  await click('Try again');
  await page.locator('.ring-phase').filter({ hasText: 'Add your dates' }).waitFor();
  await click('Homegirl');
  await page.getByText(/This reply used earlier tracking settings/).waitFor();
  assert.equal(await input.inputValue(), 'Question to keep');
  assert.ok(await button('Send message').isEnabled());
  await input.clear();
  await close();
});

for (const missed of [false, true]) {
  test(
    'corrected dates hide stale estimates while preserving a draft after a ' +
      (missed ? 'missed' : 'connected') +
      ' change',
    async (t) => {
      const { a, page, context, click, button, setup, close } = await daily(t, {
        goal: 'cycle',
        timeZone: 'UTC',
      });
      const other = a.client('ios');
      const saved = await other.captured('periods', {
        start_date: addDays(setup.date, -7),
        flow_intensity: 'light',
      });
      assert.equal(saved.status, 200);
      await page.locator('.ring-number').waitFor();
      await page.getByText(/^Last sync /).waitFor();
      await click('Homegirl');
      const field = page.getByLabel('Your message');
      await field.fill('When is my next period?');
      await click('Send message');
      const reply = page.locator('.reply > p').first();
      const earlier = await reply.innerText();
      assert.match(earlier, /\d{4}-\d\d-\d\d/);
      await field.fill('A question for later');
      if (missed) {
        await click('Today');
        await page.getByText(/^Last sync /).waitFor();
        await context.setOffline(true);
        await page.evaluate(() => window.dispatchEvent(new Event('offline')));
        await page.getByText(/^Offline · Last sync /).waitFor();
        assert.equal(await page.locator('.today-status .loading-dots').count(), 0);
      }
      await page.route('**/api/state', (r) => r.abort('connectionfailed'));
      const changed = await other.send('history/period/' + saved.body.period.id, {
        method: 'PATCH',
        body: { start_date: addDays(setup.date, -3) },
        headers: { 'If-Match': '"1"' },
      });
      assert.equal(changed.status, 200);
      if (missed) {
        await context.setOffline(false);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.getByText(/^Last sync /).waitFor();
        await click('Homegirl');
      }
      await button('Try again').waitFor();
      assert.equal(await page.getByText(earlier, { exact: true }).count(), 0);
      assert.equal(await field.inputValue(), 'A question for later');
      assert.ok(await button('Send message').isDisabled());
      await click('Today');
      assert.equal(await page.locator('.ring-number').count(), 0);
      await page
        .getByText(/Cycle dates changed/)
        .first()
        .waitFor();
      await click('Get urgent help');
      await click('Close');
      await page.unroute('**/api/state');
      await click('Try again');
      await page
        .locator('.ring-number')
        .filter({ hasText: /^Day 4$/ })
        .waitFor();
      await click('Homegirl');
      await page
        .getByText('Your estimate has changed. Open History to review it.', { exact: true })
        .waitFor();
      assert.equal(await page.getByText(earlier, { exact: true }).count(), 0);
      assert.equal(await field.inputValue(), 'A question for later');
      assert.ok(await button('Send message').isEnabled());
      await click('View saved message in History');
      await page
        .getByRole('dialog', { name: 'History' })
        .getByText(earlier, { exact: true })
        .waitFor();
      await close();
    },
  );
}

test('reconnecting after a missed pause covers the old week even if the journal cannot be read', async (t) => {
  const today = new Date().toISOString().slice(0, 10);
  const { page, setup, click, button, context, a, close } = await daily(t, {
    goal: 'pregnancy',
    dueDate: addDays(today, 119),
    timeZone: 'UTC',
  });
  await page.locator('.ring-number').waitFor();
  await page.getByText(/^Last sync /).waitFor();
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.getByText(/^Offline · Last sync /).waitFor();
  assert.equal(await page.locator('.today-status .loading-dots').count(), 0);
  const pause = await a.client('ios').send('pregnancies/' + setup.episodeId, {
    method: 'PATCH',
    headers: { 'if-match': '"' + setup.episode.revision + '"' },
    body: { action: 'pause' },
  });
  assert.equal(pause.status, 200);
  assert.equal(pause.body.trackingStatus, 'paused');
  await page.route('**/api/state', (r) => r.abort('connectionfailed'));
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.getByText(/^Last sync /).waitFor();
  await button('Try again').waitFor();
  assert.equal(await page.locator('.ring-number').count(), 0);
  await page.locator('.ring-phase').filter({ hasText: 'Tracking changed' }).waitFor();
  await click('Vault');
  assert.equal(await button('Log a movement').count(), 0);
  await page.unroute('**/api/state');
  await click('Try again');
  await page.getByRole('heading', { name: 'Updates paused' }).waitFor();
  assert.equal(await button('Log a movement').count(), 0);
  await close();
});

async function delayedNotice(t, kind) {
  const now = new Date();
  const timeZone = Intl.supportedValuesOf('timeZone').find((zone) =>
    localTime(now, zone).time.startsWith('13:'),
  );
  const period = { flow: 'light', date: addDays(localTime(now, timeZone).date, -26) };
  let publish;
  const view = await daily(t, { goal: 'cycle', timeZone, period }, undefined, async ({ s, a }) => {
    assert.equal((await a.web.send('inbox')).status, 200);
    const current = await a.web.send('state');
    assert.equal(current.status, 200);
    const reminder = current.body.reminders.find((r) => r.kind === kind);
    assert.ok(reminder);
    const frame = Buffer.from(
      'event: reminder_due\ndata: ' +
        JSON.stringify({ type: 'reminder_due', profileId: reminder.profile_id, reminder }) +
        '\n\n',
    );
    s.effects.intercept = (reply, url) => {
      if (url.pathname !== '/api/events') return reply;
      const stream = new TransformStream({
        start(controller) {
          publish = () => controller.enqueue(frame);
        },
      });
      return new Response(reply.body.pipeThrough(stream), {
        headers: reply.headers,
        status: reply.status,
      });
    };
    return reminder;
  });
  await untilValue(() => publish);
  return { ...view, publish: () => publish() };
}

test('a date correction keeps a delivered hydration notice during an interrupted refresh', async (t) => {
  const { page, a, prepared, close, publish, setup } = await delayedNotice(t, 'hydration');
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  publish();
  const notice = page.locator('.toast-region strong').filter({ hasText: prepared.title });
  await notice.waitFor();
  await page.route('**/api/state', (r) => r.abort('connectionfailed'));
  const added = await a.client('ios').captured('periods', {
    start_date: addDays(setup.date, -2),
    flow_intensity: 'light',
  });
  assert.equal(added.status, 200);
  await page
    .getByText(/Cycle dates changed/)
    .first()
    .waitFor();
  assert.equal(await notice.isVisible(), true);
  await page.clock.resume();
  await close();
});

test('a delayed period reminder cannot reappear over a newly active pregnancy on another device', async (t) => {
  const { page, a, prepared, close, publish } = await delayedNotice(t, 'period_upcoming');
  publish();
  const notice = page.locator('.toast-region strong').filter({ hasText: prepared.title });
  await notice.waitFor();
  const changed = page.waitForResponse(
    async (response) =>
      response.url().endsWith('/api/state') &&
      response.status() === 200 &&
      (await response.json()).trackingStatus === 'undated',
  );
  assert.equal((await a.client('ios').captured('pregnancies', { reminders: true })).status, 200);
  assert.equal((await (await changed).json()).cycleEnabled, false);
  await notice.waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    window.periodNotices = [];
    new MutationObserver(() => {
      const message = document.querySelector('.toast-region strong');
      if (message) window.periodNotices.push(message.textContent);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const refreshed = page.waitForResponse(
    (r) => r.url().endsWith('/api/state') && r.status() === 200,
  );
  publish();
  const latest = await (await refreshed).json();
  assert.equal(latest.cycle, null);
  assert.equal(
    latest.reminders.some((r) => r.kind === 'period_upcoming'),
    false,
  );
  await page.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  assert.equal(await notice.count(), 0);
  assert.equal(
    await page.evaluate((text) => window.periodNotices.includes(text), prepared.title),
    false,
  );
  await close();
});

test('choosing only an uncertain answer saves privately with no extra observation or visit action', async (t) => {
  const { click, page, button, a, close } = await daily(t, { goal: 'cycle' });
  await click('Quick check-in');
  const check = page.getByRole('dialog', { name: 'Quick check-in' });
  await check.locator('select[name=pregnancy_context]').selectOption('uncertain');
  await click('Save check-in');
  await check.getByText(/Saved to your space|Choose a value/).waitFor();
  assert.match(await check.innerText(), /Saved to your space/);
  assert.equal(await button('Use this check-in in a visit brief').count(), 0);
  await click('Done');
  await page.locator('.ring-phase').filter({ hasText: 'Estimates paused' }).waitFor();
  const view = (await a.web.send('state')).body;
  assert.equal(view.todayLog.pregnancy_context, 'uncertain');
  assert.equal(view.todayLog.pain_level, null);
  assert.deepEqual(view.todayLog.symptoms_json, []);
  assert.equal(view.episodeId, null);
  await close();
});
