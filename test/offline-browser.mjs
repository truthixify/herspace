import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolatedInstall } from './installed-harness.mjs';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('a disconnected web check-in warns on leaving and retries from memory with the original key', async (t) => {
  const { page, context, button, click, close, db } = await daily(t, { goal: 'pregnancy' });
  const posts = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/logs')) posts.push(request.postDataJSON());
  });
  const unloading = () =>
    page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  assert.equal(await unloading(), false);
  await click('Quick check-in');
  await context.setOffline(true);
  const form = page.getByRole('dialog', { name: 'Quick check-in' });
  await form.getByText('Reduced fetal movement', { exact: true }).click();
  await form.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, 0);
  assert.ok(await unloading());
  const prompt = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await prompt;
  assert.equal(dialog.type(), 'beforeunload');
  await dialog.dismiss();
  assert.equal(page.isClosed(), false);
  assert.equal(await form.getByLabel('Reduced fetal movement').isChecked(), true);
  await context.setOffline(false);
  await click('Retry save');
  await button('Done').waitFor();
  assert.equal(await unloading(), false);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, 1);
  assert.equal(
    db.prepare('SELECT created_at FROM daily_logs').get().created_at,
    posts[0].occurredAt,
  );
  await click('Done');
  await close();
});

test('installed entry screen limits local access after a cold start, cancel, disk failure and reconnect', async (t) => {
  const { a, app, page, button, click } = await isolatedInstall(t, 'ios');
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  app.offline = true;
  app.cancel = true;
  await page.reload();
  await click('Unlock offline entries');
  await page.getByText(/still locked/).waitFor();
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('History').count(), 0);
  assert.ok(await button('Get urgent help').first().isVisible());
  app.cancel = false;
  await click('Unlock offline entries');
  await button('Quick check-in').waitFor();
  await auditScreen(page, 'light', 'Private offline capture');
  assert.equal(await button('History').count(), 0);
  assert.equal(await button('Account & privacy').count(), 0);
  await click('Log a movement');
  await page.getByText(/Movement saved on this phone/).waitFor();
  assert.equal(JSON.parse(app.file).items.length, 1);
  app.full = true;
  await click('Quick check-in');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  await sheet.getByText('Reduced fetal movement', { exact: true }).click();
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(JSON.parse(app.file).items.length, 1);
  assert.ok(await sheet.getByRole('region', { name: 'Urgent guidance' }).isVisible());
  app.full = false;
  await click('Retry save');
  await click('Done');
  const copy = JSON.parse(app.file).items;
  assert.equal(copy.length, 2);
  assert.deepEqual(copy[1], app.failedSave);
  assert.deepEqual(app.posts, []);
  assert.equal((await a.web.send('history?kind=movement')).body.items.length, 0);
  app.verified = false;
  await page.reload();
  await button('Unlock offline entries').waitFor();
  assert.equal(await page.getByText(/2 pending/).count(), 0);
  await click('Unlock offline entries');
  await page.getByText('2 pending').waitFor();
  await click('Reconnect and sync');
  await page.getByText('2 pending').waitFor();
  app.offline = false;
  await click('Reconnect and sync');
  await button('History').waitFor();
  await app.whenStored((book) => book?.items.length === 0);
  assert.equal(JSON.parse(app.file).items.length, 0);
  assert.deepEqual(
    app.posts.map((i) => i.clientEventId),
    copy.map((i) => i.clientEventId),
  );
  assert.deepEqual(
    app.posts.map((i) => i.occurredAt),
    copy.map((i) => i.occurredAt),
  );
  assert.equal((await a.web.send('history?kind=movement')).body.items.length, 1);
  assert.equal((await a.web.send('history?kind=log')).body.items.length, 1);
  assert.deepEqual(app.errors, []);
});
test('without approval a cold start stays covered and a loaded form cannot announce a local save', async (t) => {
  const { app, page, button, click } = await isolatedInstall(t, 'android', { closed: true });
  app.offline = true;
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(await page.getByText(/Saved on this phone/).count(), 0);
  assert.equal(app.file ? JSON.parse(app.file).items.length : 0, 0);
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.deepEqual(app.posts, []);
  assert.deepEqual(app.errors, []);
});
test('an upgraded build cannot reopen a prior offline window without reconciling', async (t) => {
  const { app, page, button } = await isolatedInstall(t, 'android');
  const old = app.file;
  assert.equal(JSON.parse(old).offline.build, '2');
  app.build = '3';
  app.offline = true;
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(app.file, old);
  assert.equal(await button('Quick check-in').count(), 0);
  app.offline = false;
  await button('Try again').click();
  await button('Quick check-in').waitFor();
  assert.equal(JSON.parse(app.file).offline.build, '3');
  assert.deepEqual(app.errors, []);
});

test('a connection lost while typing requires device verification and preserves the original capture through cancellation', async (t) => {
  const { app, page, button, click } = await isolatedInstall(t, 'android');
  await click('Quick check-in');
  await click('Record no pain');
  app.offline = true;
  app.cancel = true;
  await click('Save check-in');
  await page.getByText(/Verification cancelled/).waitFor();
  const canceledAt = Date.now();
  assert.equal(JSON.parse(app.file).items.length, 0);
  assert.equal(await button('Retry save').count(), 1);
  app.cancel = false;
  await click('Retry save');
  await button('Done').waitFor();
  assert.ok(app.verified);
  const { items } = JSON.parse(app.file);
  assert.equal(items.length, 1);
  assert.ok(Date.parse(items[0].occurredAt) <= canceledAt);
  assert.deepEqual(app.posts, []);
  assert.deepEqual(app.errors, []);
});

test('a confirmed change to tracking removes a stale offline movement option without changing a pending entry', async (t) => {
  const { app, a, page, button, click } = await isolatedInstall(t, 'ios');
  const old = JSON.parse(app.file).offline;
  const { episode } = (await a.web.send('state')).body;
  assert.equal(old.episodeId, episode.id);
  app.offline = true;
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await click('Done');
  const items = JSON.parse(app.file).items;
  assert.equal(items.length, 1);
  assert.equal(
    (
      await a.web.send('pregnancies/' + episode.id, {
        method: 'PATCH',
        headers: { 'if-match': '"' + episode.revision + '"' },
        body: { action: 'end' },
      })
    ).status,
    200,
  );
  app.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('herspace-resume')));
  await app.whenStored((book) => book?.offline?.episodeId === null);
  const updated = JSON.parse(app.file);
  assert.equal(updated.offline.episodeId, null);
  for (const request of app.posts) assert.equal(request.episodeId, episode.id);
  if (updated.items.length) assert.equal(updated.items[0].episodeId, episode.id);
  else
    assert.equal(
      (await a.web.send('history?kind=log&episodeId=' + episode.id)).body.items.length,
      1,
    );
  app.verified = false;
  app.offline = true;
  await page.reload();
  await click('Unlock offline entries');
  await button('Quick check-in').waitFor();
  assert.equal(await button('Log a movement').count(), 0);
  assert.deepEqual(app.errors, []);
});

test('a withdrawn offline interval clears the stored permission before a disconnected restart', async (t) => {
  const { s, app, button, page, click } = await isolatedInstall(t, 'ios');
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  delete s.config.HERSPACE_OFFLINE_MINUTES;
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await click('Done');
  await app.whenStored((book) => !book?.offline && !book?.items.length);
  assert.equal(app.posts.length, 1);
  assert.equal(app.file ? JSON.parse(app.file).offline : undefined, undefined);
  app.offline = true;
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.deepEqual(app.errors, []);
});
