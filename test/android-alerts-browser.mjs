import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { planner } from './appointments-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { isolatedInstall } from './installed-harness.mjs';
import { addDays } from '../src/domain/dates.ts';
import { untilValue } from './index-harness.mjs';

function enabledDevice() {
  return {
    preferences: new Map(),
    pending: [],
    targets: [],
    asked: 0,
    permission: 'granted',
    settings: {
      notifications: true,
      remindersMuted: false,
      updatesMuted: false,
      restricted: false,
      batterySaver: false,
    },
  };
}
async function open(t) {
  const alerts = enabledDevice();
  const installed = await isolatedInstall(t, 'android', {
    alerts,
    goal: 'cycle',
    viewport: { width: 320, height: 730 },
  });
  const { page, click, a } = installed;
  const { plan, state, edit } = await planner(t, installed);
  const created = await a.web.captured(
    'appointments',
    { ...plan, occurredAt: new Date().toISOString() },
    randomUUID(),
  );
  assert.equal(created.status, 200);
  const snapshot = await state();
  assert.ok(snapshot.remindersEnabled);
  assert.ok(snapshot.reminderSchedule.items.some((n) => n.kind === 'appointment_prep'));
  await page.reload();
  const sheet = page.getByRole('dialog', { name: 'On this phone' });
  const changed = () => page.evaluate(() => window.testAlertSettingsChanged({}));
  const back = () => page.evaluate(() => window.testBackButton({}));
  await click('Phone reminders and haptics');
  await sheet.getByText('Phone reminders are off.').waitFor();
  return { ...installed, alerts, sheet, changed, back, edit, visit: created.body.appointment };
}
test('a cancelled visit is withdrawn on reconnect without touching another local or tagged alert', async (t) => {
  const { page, click, alerts, sheet, app, visit, edit, a } = await open(t);
  await click('Allow phone reminders');
  await sheet.getByText(/reminders scheduled on this phone/).waitFor();
  const snapshot = (await a.web.send('state')).body;
  const marker = snapshot.reminderSchedule.items.find((i) => i.kind === 'appointment_prep')?.marker;
  assert.ok(marker);
  const visitNotice = alerts.pending.find((n) => n.extra.stamp === marker);
  assert.ok(visitNotice);
  await app.whenStored((book) =>
    book?.periodAlerts?.registrations?.some((n) => n.marker === marker),
  );
  const copy = JSON.parse(app.file).periodAlerts.registrations;
  assert.deepEqual(
    copy.find((n) => n.marker === marker),
    { id: visitNotice.id, marker },
  );
  assert.equal(JSON.stringify(copy).includes(visit.id), false);
  const unaffected = alerts.pending.map((n) => n.id).filter((id) => id !== visitNotice.id);
  assert.ok(unaffected.length);
  await page.goto('about:blank');
  alerts.pending = alerts.pending.filter((n) => n !== visitNotice);
  const keep = [{ id: visitNotice.id, tag: 'remote' }, { id: 0 }];
  alerts.delivered = [...keep, { id: visitNotice.id }];
  assert.equal((await edit(visit, { cancel: true })).status, 200);
  await page.goBack();
  await click('Phone reminders and haptics');
  await sheet.getByText(/reminders scheduled on this phone/).waitFor();
  assert.deepEqual(alerts.delivered, keep);
  assert.deepEqual(
    alerts.pending.map((n) => n.id),
    unaffected,
  );
  assert.equal(
    JSON.parse(app.file).periodAlerts.registrations.some((n) => n.marker === marker),
    false,
  );
  assert.deepEqual(app.errors, []);
});
test('an unread tracking change withdraws phone notices until a verified plan arrives', async (t) => {
  const alerts = enabledDevice();
  alerts.preferences.set('phoneReminders', 'on');
  const { page, app, a, click, button } = await isolatedInstall(t, 'android', {
    alerts,
    goal: 'cycle',
  });
  const date = addDays((await a.web.send('state')).body.date, -23);
  assert.equal(
    (await a.web.captured('periods', { start_date: date, flow_intensity: 'light' })).status,
    200,
  );
  const { reminderSchedule } = (await a.web.send('state')).body;
  const marker = reminderSchedule.items.find((item) => item.kind === 'period_upcoming')?.marker;
  assert.ok(marker);
  await page.reload();
  await button('Quick check-in').waitFor();
  await page.locator('.ring-number').waitFor();
  await app.whenStored((book) => book?.offline?.periodMarkers?.includes(marker));
  const notice = alerts.pending.find((n) => n.extra.stamp === marker);
  assert.ok(notice);
  alerts.delivered = [{ id: notice.id }];
  await page.route('**/api/state', (route) => route.abort('connectionfailed'));
  const started = await a.web.captured('pregnancies', { reminders: true });
  assert.equal(started.status, 200);
  await button('Try again').waitFor();
  await page.locator('.ring-phase').filter({ hasText: 'Tracking changed' }).waitFor();
  await untilValue(() => alerts.pending.length === 0 && alerts.delivered.length === 0);
  assert.equal(JSON.parse(app.session).offlineLimit, 0);
  await click('Phone reminders and haptics');
  const sheet = page.getByRole('dialog', { name: 'On this phone' });
  await sheet.getByText(/Tracking changed/).waitFor();
  await click('Close');
  await page.unroute('**/api/state');
  await click('Try again');
  await page.getByText('Add dates whenever you’re ready.').waitFor();
  await app.whenStored((book) => book?.offline?.episodeId === started.body.episodeId);
  await untilValue(() => alerts.pending.length > 0);
  assert.ok(!alerts.pending.some((item) => item.extra.stamp === marker));
  assert.deepEqual(alerts.delivered, []);
  assert.deepEqual(app.errors, []);
});

test('Android distinguishes registration from blocked channels and battery restrictions, retains intent, rechecks on restart and obeys Back', async (t) => {
  const { page, click, button, alerts, sheet, changed, back, app } = await open(t);
  await click('Allow phone reminders');
  await sheet.getByText(/reminders scheduled on this phone/).waitFor();
  assert.ok(alerts.pending.length > 0);
  const initial = alerts.pending.map((n) => n.extra.stamp).sort();
  for (const item of alerts.pending) {
    assert.equal(item.title, 'HerSpace');
    assert.equal(item.body, 'You have a reminder.');
    assert.equal(item.isExactNotification, false);
    assert.deepEqual(Object.keys(item.extra), ['stamp']);
  }
  const dropped = alerts.pending[0].id;
  alerts.missing = dropped;
  await page.reload();
  await click('Phone reminders and haptics');
  await sheet.getByText(/reminders scheduled on this phone/).waitFor();
  assert.equal(alerts.repaired, dropped);
  assert.deepEqual(alerts.pending.map((n) => n.extra.stamp).sort(), initial);
  alerts.settings.batterySaver = true;
  await changed();
  await sheet.getByText(/Battery Saver is on/).waitFor();
  alerts.settings.restricted = true;
  alerts.settings.remindersMuted = true;
  alerts.settings.updatesMuted = true;
  // An OS registration can disappear while Capacitor still has its reboot record.
  alerts.missing = alerts.pending[0].id;
  await changed();
  await sheet.getByText(/Notifications are unavailable/).waitFor();
  assert.equal(alerts.pending.length, 0);
  alerts.missing = undefined;
  await button('Review app battery settings').waitFor();
  await auditScreen(page, 'light', 'Android battery and channels');
  await click('Review reminder channel');
  await click('Review update channel');
  await click('Review app battery settings');
  assert.deepEqual(alerts.targets, ['reminders', 'updates', 'app']);
  assert.equal(alerts.preferences.get('phoneReminders'), 'on');
  await back();
  await sheet.waitFor({ state: 'detached' });
  alerts.settings.remindersMuted = false;
  alerts.settings.updatesMuted = false;
  alerts.settings.restricted = false;
  await page.reload();
  await click('Phone reminders and haptics');
  await sheet.getByText(/reminders scheduled on this phone/).waitFor();
  assert.deepEqual(alerts.pending.map((n) => n.extra.stamp).sort(), initial);
  assert.equal(alerts.asked, 0);
  alerts.settings.notifications = false;
  alerts.permission = 'denied';
  await changed();
  await sheet.getByText(/Notifications are unavailable/).waitFor();
  await click('Open notification settings');
  assert.equal(alerts.targets.at(-1), 'alerts');
  assert.equal(alerts.pending.length, 0);
  await click('Turn off phone reminders');
  await sheet.getByText('Phone reminders are off.').waitFor();
  alerts.settings.notifications = true;
  alerts.permission = 'granted';
  await changed();
  await sheet.getByText('Phone reminders are off.').waitFor();
  assert.equal(alerts.pending.length, 0);
  assert.equal(alerts.preferences.get('phoneReminders'), 'off');
  assert.deepEqual(app.errors, []);
});
test('Android settings failures keep urgent help accessible and a retry does not prompt for permission', async (t) => {
  const { page, sheet, click, button, alerts, changed, back } = await open(t);
  alerts.permission = 'denied';
  alerts.settings.notifications = false;
  await click('Allow phone reminders');
  await button('Open notification settings').waitFor();
  await sheet.getByText(/Notifications are unavailable/).waitFor();
  assert.equal(alerts.asked, 1);
  alerts.fail = true;
  await click('Open notification settings');
  await sheet.getByText(/Open Android Settings and choose Apps/).waitFor();
  await changed();
  await sheet.getByText(/Couldn’t check your Android settings/).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Get urgent help' }).count(), 0);
  await back();
  await sheet.waitFor({ state: 'detached' });
  assert.equal(await button('Get urgent help').count(), 1);
  await click('Get urgent help');
  const help = page.getByRole('dialog', { name: 'Get urgent help' });
  await help.waitFor();
  await back();
  await help.waitFor({ state: 'detached' });
  await click('Phone reminders and haptics');
  await sheet.getByText(/Couldn’t check your Android settings/).waitFor();
  alerts.fail = false;
  await click('Check Android settings again');
  await button('Open notification settings').waitFor();
  assert.equal(alerts.asked, 1);
  assert.equal(alerts.pending.length, 0);
});

for (const [platform, response] of [
  ['ios', 'uncertain'],
  ['android', 'current'],
  ['android', 'recent'],
]) {
  test(
    platform + ' keeps unrelated notices after a disconnected ' + response + ' check-in',
    async (t) => {
      const alerts = enabledDevice();
      alerts.preferences.set('phoneReminders', 'on');
      const { page, app, a, click, button } = await isolatedInstall(t, platform, {
        alerts,
        goal: 'cycle',
      });
      const date = addDays((await a.web.send('state')).body.date, -23);
      assert.equal(
        (await a.web.captured('periods', { start_date: date, flow_intensity: 'light' })).status,
        200,
      );
      const state = (await a.web.send('state')).body;
      const marker = state.reminderSchedule.items.find(
        (item) => item.kind === 'period_upcoming',
      )?.marker;
      const water = state.reminderSchedule.items.find((item) => item.kind === 'hydration')?.marker;
      assert.ok(marker && water);
      await page.reload();
      await button('Quick check-in').waitFor();
      await app.whenStored((book) => book?.offline?.periodMarkers?.includes(marker));
      const notice = alerts.pending.find((item) => item.extra.stamp === marker);
      const unrelated = alerts.pending.find((item) => item.extra.stamp === water);
      assert.ok(notice && unrelated);
      const copy = JSON.parse(app.file);
      assert.deepEqual(copy.periodAlerts.ids, [notice.id]);
      assert.equal(JSON.stringify(copy).includes(date), false);
      alerts.pending = alerts.pending.filter((n) => n !== notice && n !== unrelated);
      const pending = alerts.pending.map((item) => item.id);
      assert.ok(pending.length);
      const keep = [{ id: unrelated.id }];
      if (platform === 'android') keep.push({ id: notice.id, tag: 'remote' });
      alerts.delivered = [...keep, { id: notice.id }];
      app.offline = true;
      await page.reload();
      await click('Unlock offline entries');
      await click('Quick check-in');
      const form = page.getByRole('dialog', { name: 'Quick check-in' });
      await form.locator('select[name=pregnancy_context]').selectOption(response);
      await form.getByLabel('Notes', { exact: true }).fill('A short walk');
      await click('Save check-in');
      await click('Done');
      await page.getByText('1 pending').waitFor();
      assert.equal(JSON.parse(app.file).items[0].payload.pregnancy_context, response);
      assert.deepEqual(
        alerts.delivered,
        response === 'recent' ? [...keep, { id: notice.id }] : keep,
      );
      assert.deepEqual(
        alerts.pending.map((item) => item.id),
        pending,
      );
      assert.deepEqual(app.posts, []);
      app.offline = false;
      await click('Reconnect and sync');
      await app.whenStored((book) => book?.items.length === 0);
      assert.equal(app.posts.length, 1);
      const synced = (await a.web.send('state')).body;
      assert.equal(synced.cycleEnabled, response === 'recent');
      assert.equal(synced.profile.last_period_start, date);
      assert.equal(synced.episodeId, null);
      assert.equal(
        alerts.pending.some((item) => item.id === notice.id),
        response === 'recent',
      );
      assert.ok(alerts.pending.some((item) => item.id === unrelated.id));
      assert.deepEqual(app.errors, []);
    },
  );
}
