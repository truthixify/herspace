import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isolatedInstall } from './installed-harness.mjs';
import { encodeSelection } from '../www/src/voice/clip.ts';
import { begin, speechOwner } from './voice-harness.mjs';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('an interrupted iPhone launch retries on recovery and shows one sign-in without exposing the fetch error', async (t) => {
  const { page, button, app, s } = await isolatedInstall(t, 'ios', {
    signedOut: true,
    links: true,
    authenticationSession: true,
  });
  await page.addInitScript(() => {
    const read = window.fetch;
    window.sessionReads = 0;
    window.fetch = async (...args) => {
      if (String(args[0]).endsWith('/api/session')) {
        window.sessionReads++;
        if (window.sessionReads === 1) throw new DOMException('Fetch is aborted', 'AbortError');
      }
      return read(...args);
    };
  });
  const exchanges = s.fields.exchanges;
  for (const cause of ['online', 'herspace-resume', 'timer', 'manual']) {
    await page.reload();
    await button('Try again').waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /fetch|abort|timeout/i);
    assert.match(await page.getByRole('alert').innerText(), /reconnect automatically/);
    if (cause === 'manual') await button('Try again').click();
    else if (cause !== 'timer')
      await page.evaluate((cause) => {
        window.dispatchEvent(new Event(cause));
        window.dispatchEvent(new Event('online'));
      }, cause);
    await button('Sign in').waitFor();
    assert.equal(await button('Sign in').count(), 1);
    assert.equal(await page.evaluate(() => window.sessionReads), 2);
    assert.equal(s.fields.exchanges, exchanges);
    assert.ok(!app.session);
  }
});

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
  await page.getByText('Still locked. Try again when you’re ready.', { exact: true }).waitFor();
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('History').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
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

test('a tracking change during a storage failure blocks outdated movement entry after an offline restart', async (t) => {
  const { app, a, page, button, click } = await isolatedInstall(t, 'ios');
  const { episode } = (await a.web.send('state')).body;
  assert.equal(JSON.parse(app.file).offline.episodeId, episode.id);
  await click('Quick check-in');
  const form = page.getByRole('dialog', { name: 'Quick check-in' });
  await form.getByLabel('Reduced fetal movement').waitFor({ state: 'attached' });
  await form.getByLabel('Notes', { exact: true }).fill('Keep this draft');
  app.full = true;
  await page.route('**/api/state', (route) => route.abort('connectionfailed'));
  const change = await a.web.send('pregnancies/' + episode.id, {
    method: 'PATCH',
    headers: { 'if-match': '"' + episode.revision + '"' },
    body: { action: 'end' },
  });
  assert.equal(change.status, 200);
  await form
    .getByText(/Tracking changed/)
    .first()
    .waitFor();
  assert.equal(await form.getByLabel('Notes', { exact: true }).inputValue(), 'Keep this draft');
  assert.equal(await form.getByLabel('Reduced fetal movement').count(), 0);
  assert.ok(await button('Save check-in').isDisabled());
  await form.getByText('Heavy bleeding', { exact: true }).click();
  await form.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  app.offline = true;
  app.full = false;
  await page.reload();
  await button('Try again').waitFor();
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  assert.equal(JSON.parse(app.session).offlineLimit, 0);
  assert.equal(JSON.parse(app.file).offline.episodeId, episode.id);
  assert.deepEqual(app.posts, []);
  await page.unroute('**/api/state');
  app.offline = false;
  await click('Try again');
  await button('Quick check-in').waitFor();
  await app.whenStored((book) => book?.offline?.episodeId === null);
  await click('Vault');
  assert.equal(await button('Log a movement').count(), 0);
  assert.equal(JSON.parse(app.session).offlineLimit, 30);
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

test('a verified iPhone session with an unreachable journal can use its original offline window', async (t) => {
  const { a, app, page, button, click } = await isolatedInstall(t, 'ios', { goal: 'cycle' });
  const saved = JSON.parse(app.file).offline;
  const session = app.session;
  const journal = '**/api/state';
  await page.route(journal, (route) =>
    route.fulfill({ status: 503, json: { error: 'Space unavailable.' } }),
  );
  const checked = page.waitForResponse((r) => r.url().endsWith('/api/session') && r.ok());
  await page.reload();
  await checked;
  await button('Unlock offline entries').waitFor();
  assert.equal(JSON.parse(app.file).offline.access.until, saved.access.until);
  assert.equal(await button('Get urgent help').count(), 0);
  assert.equal(await button('History').count(), 0);
  await click('Unlock offline entries');
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await click('Done');
  await page.getByText('1 pending').waitFor();
  assert.deepEqual(app.posts, []);
  assert.equal(app.session, session);
  await page.unroute(journal);
  await click('Reconnect and sync');
  await app.whenStored((book) => book?.items.length === 0);
  assert.equal(app.posts.length, 1);
  assert.equal((await a.web.send('history?kind=log')).body.items.length, 1);
  assert.deepEqual(app.errors, []);
});

test('a locked phone covers a check-in, restores it to its original timeline and never autosaves', async (t) => {
  const { app, button, page, click } = await isolatedInstall(t, 'ios');
  const note = randomUUID();
  await click('Quick check-in');
  await click('Record no pain');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  await sheet.getByText('Reduced fetal movement', { exact: true }).click();
  await sheet.getByLabel('Notes', { exact: true }).fill(note);
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await app.whenStored((book) => book?.alert);
  app.locked = true;
  app.verified = false;
  await page.evaluate(() => window.testPrivacyChanged({}));
  await button('Unlock HerSpace').waitFor();
  assert.equal(await sheet.count(), 0);
  assert.equal(await page.getByText(note).count(), 0);
  assert.ok(!app.file.includes(note) && !app.session.includes(note));
  assert.equal(await button('Get urgent help').count(), 0);
  app.cancel = true;
  await click('Unlock HerSpace');
  await page.getByText('Still locked. Try again when you’re ready.', { exact: true }).waitFor();
  assert.equal(await button('Resume check-in').count(), 0);
  app.cancel = false;
  await click('Unlock HerSpace');
  await click('Resume check-in');
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  assert.equal(await sheet.getByLabel('Notes', { exact: true }).inputValue(), note);
  assert.equal(await sheet.getByLabel('Reduced fetal movement').isChecked(), true);
  assert.equal(await sheet.getByRole('slider').getAttribute('aria-valuetext'), '0 out of 10');
  assert.deepEqual(app.posts, []);
  await click('Save check-in');
  await click('Done');
  await app.whenStored((book) => book?.items.length === 0);
  assert.equal(app.posts.length, 1);
  assert.equal(app.posts[0].free_text, note);
  assert.equal(app.posts[0].minimumLevel, 'urgent');
  assert.deepEqual(app.errors, []);
});

test('locking as a save reaches protected storage never restores a second copy of the form', async (t) => {
  const { app, button, page, click, a } = await isolatedInstall(t, 'android');
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  app.afterStore = (book) => {
    if (book?.items.length) return release.promise;
  };
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await app.whenStored((book) => book?.items.length === 1);
  const saved = JSON.parse(app.file).items[0];
  app.locked = true;
  await page.evaluate(() => window.testPrivacyChanged({}));
  await button('Unlock HerSpace').waitFor();
  release.resolve();
  await click('Unlock HerSpace');
  await button('Quick check-in').waitFor();
  assert.equal(await button('Resume check-in').count(), 0);
  await app.whenStored((book) => book?.items.length === 0);
  assert.deepEqual(
    app.posts.map((entry) => entry.clientEventId),
    [saved.clientEventId],
  );
  assert.equal((await a.web.send('history?kind=log')).body.items.length, 1);
  assert.deepEqual(app.errors, []);
});

test('discarding an unfinished check-in keeps saved entries and clears only the form', async (t) => {
  const { app, page, button, click } = await isolatedInstall(t, 'ios');
  app.offline = true;
  await page.reload();
  await click('Unlock offline entries');
  await click('Log a movement');
  await app.whenStored((book) => book?.items.length === 1);
  const saved = JSON.parse(app.file).items;
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  const note = randomUUID();
  await click('Quick check-in');
  await sheet.getByLabel('Notes', { exact: true }).fill(note);
  await sheet.locator('[name=sleep]').fill('7.');
  await sheet.locator('[name=water]').fill('03');
  await sheet.locator('[name=cravings]').fill('tea ');
  await click('Discard unsaved check-in');
  await click('Keep editing');
  assert.equal(await sheet.getByLabel('Notes', { exact: true }).inputValue(), note);
  assert.equal(await sheet.locator('[name=sleep]').inputValue(), '7.');
  assert.equal(await sheet.locator('[name=water]').inputValue(), '03');
  assert.equal(await sheet.locator('[name=cravings]').inputValue(), 'tea ');
  await click('Discard unsaved check-in');
  await click('Discard answers');
  await button('Quick check-in').waitFor();
  assert.equal(await button('Continue check-in').count(), 0);
  await click('Quick check-in');
  assert.equal(await sheet.getByLabel('Notes', { exact: true }).inputValue(), '');
  assert.deepEqual(JSON.parse(app.file).items, saved);
  assert.deepEqual(app.posts, []);
  assert.deepEqual(app.errors, []);
});

test('an interrupted Android form keeps its original episode and alert through a change on the web', async (t) => {
  const { a, app, button, page, click } = await isolatedInstall(t, 'android');
  const { episode } = (await a.web.send('state')).body;
  app.offline = true;
  await page.reload();
  await click('Unlock offline entries');
  await click('Quick check-in');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  const note = randomUUID();
  await sheet.getByLabel('Notes', { exact: true }).fill(note);
  app.full = true;
  await sheet.getByText('Reduced fetal movement', { exact: true }).click();
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await click('Save check-in');
  await button('Retry save').waitFor();
  const attempted = app.failedSave;
  assert.equal(attempted.episodeId, episode.id);
  assert.ok(!JSON.parse(app.file).alert);
  await click('Close');
  await button('Continue check-in').waitFor();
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
  app.full = false;
  app.offline = false;
  await click('Reconnect and sync');
  await click('Resume check-in');
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await sheet.getByText(/started in a different timeline/).waitFor();
  assert.equal(await sheet.getByLabel('Notes', { exact: true }).inputValue(), note);
  assert.ok(await sheet.getByLabel('Reduced fetal movement').isChecked());
  await click('Save check-in');
  await sheet.getByText(/Tracking changed/).waitFor();
  assert.deepEqual(app.posts, []);
  await click('Use current timeline');
  await click('Retry save');
  await click('Done');
  await app.whenStored((book) => book?.items.length === 0);
  assert.equal(app.posts.length, 1);
  assert.equal(app.posts[0].episodeId, null);
  assert.notEqual(app.posts[0].clientEventId, attempted.clientEventId);
  assert.equal(app.posts[0].minimumLevel, 'urgent');
  assert.equal(app.posts[0].free_text, note);
  assert.deepEqual(app.errors, []);
});

test('a save session check alone cannot extend access using the open screen’s older journal', async (t) => {
  const { s, app, page, button, click } = await isolatedInstall(t, 'ios', { goal: 'cycle' });
  const before = JSON.parse(app.file).offline.access;
  s.config.HERSPACE_OFFLINE_MINUTES = 60;
  await page.route('**/api/state', (r) =>
    r.fulfill({ status: 503, json: { error: 'Space unavailable.' } }),
  );
  await click('Quick check-in');
  await click('Record no pain');
  const blocked = page.waitForResponse(
    (r) => r.url().endsWith('/api/state') && r.status() === 503 && app.posts.length > 0,
  );
  await click('Save check-in');
  await click('Done');
  await blocked;
  await app.whenStored((book) => book?.items.length === 0);
  assert.equal(app.posts.length, 1);
  assert.deepEqual(JSON.parse(app.file).offline.access, before);
  assert.equal(JSON.parse(app.session).offlineLimit, 30);
  await page.unroute('**/api/state');
  await page.reload();
  await button('History').waitFor();
  assert.equal(JSON.parse(app.session).offlineLimit, 60);
  assert.equal(JSON.parse(app.file).offline.access.minutes, 60);
  assert.deepEqual(app.errors, []);
});

test('a withdrawn offline interval stays withdrawn after a journal outage and another cold start', async (t) => {
  const { s, app, button, page } = await isolatedInstall(t, 'android');
  assert.ok(JSON.parse(app.file).offline);
  delete s.config.HERSPACE_OFFLINE_MINUTES;
  await page.route('**/api/state', (r) =>
    r.fulfill({ status: 503, json: { error: 'Space unavailable.' } }),
  );
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(app.file && JSON.parse(app.file).offline, undefined);
  app.offline = true;
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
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

test('an open check-in keeps its answers when a new offline restriction meets full storage', async (t) => {
  const { s, app, button, page, click } = await isolatedInstall(t, 'ios', { links: true });
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  await click('Quick check-in');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  await sheet.getByText('Reduced fetal movement', { exact: true }).click();
  app.full = true;
  delete s.config.HERSPACE_OFFLINE_MINUTES;
  const checked = page.waitForResponse((r) => r.url().endsWith('/api/session') && r.ok());
  await click('Save check-in');
  await checked;
  await button('Retry save').waitFor();
  assert.ok(await sheet.getByRole('region', { name: 'Urgent guidance' }).isVisible());
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  assert.deepEqual(app.posts, []);
  app.offline = true;
  app.full = false;
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  app.offline = false;
  await click('Try again');
  await button('Quick check-in').waitFor();
  assert.equal(app.file && JSON.parse(app.file).offline, undefined);
  assert.deepEqual(app.errors, []);
});

test('a shorter Android deadline survives a failed save and a longer one requires journal access', async (t) => {
  const { s, app, button, page, click } = await isolatedInstall(t, 'android');
  const initial = JSON.parse(app.file).offline.access;
  const deadline = await page.evaluate(
    (start) => new Date(Date.parse(start) + 120000).toLocaleString(),
    initial.checkedAt,
  );
  await click('Quick check-in');
  await click('Record no pain');
  app.full = true;
  s.config.HERSPACE_OFFLINE_MINUTES = 2;
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  assert.equal(JSON.parse(app.session).offlineLimit, 2);
  app.offline = true;
  app.full = false;
  await page.reload();
  await click('Unlock offline entries');
  await page.getByText('Entry access ends ' + deadline).waitFor();
  app.offline = false;
  s.config.HERSPACE_OFFLINE_MINUTES = 30;
  await page.route('**/api/state', (r) =>
    r.fulfill({ status: 503, json: { error: 'Space unavailable.' } }),
  );
  await click('Reconnect and sync');
  await app.whenStored((book) => book?.offline?.access.minutes === 2);
  await page.getByText('Entry access ends ' + deadline).waitFor();
  assert.equal(JSON.parse(app.session).offlineLimit, 2);
  await page.unroute('**/api/state');
  await click('Reconnect and sync');
  await button('History').waitFor();
  assert.equal(JSON.parse(app.session).offlineLimit, 30);
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  assert.deepEqual(app.posts, []);
  assert.deepEqual(app.errors, []);
});

test('a failed permission withdrawal write preserves the queued movement but cannot reopen it offline', async (t) => {
  const { s, app, button, page, click } = await isolatedInstall(t, 'android', { links: true });
  app.offline = true;
  await page.reload();
  await click('Unlock offline entries');
  await click('Log a movement');
  await app.whenStored((book) => book?.items.length === 1);
  const held = JSON.parse(app.file).items;
  app.offline = false;
  app.full = true;
  delete s.config.HERSPACE_OFFLINE_MINUTES;
  await page.route('**/api/state', (r) =>
    r.fulfill({ status: 503, json: { error: 'Space unavailable.' } }),
  );
  await page.reload();
  await page.getByText(/couldn’t update offline access/i).waitFor();
  assert.equal(JSON.parse(app.file).items[0].clientEventId, held[0].clientEventId);
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  app.offline = true;
  app.full = false;
  await page.reload();
  await button('Try again').waitFor();
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.equal(await button('Quick check-in').count(), 0);
  assert.deepEqual(JSON.parse(app.file).items, held);
  app.offline = false;
  await click('Try again');
  await button('Sign in').waitFor();
  assert.deepEqual(JSON.parse(app.file).items, held);
  assert.deepEqual(app.posts, []);
});

for (const channel of ['ios', 'android'])
  test(
    'a disconnected ' +
      channel +
      ' queue clears on verified contact after account closure without sending drafts',
    async (t) => {
      const { s, a, app, client, page, button, click } = await isolatedInstall(t, channel, {
        links: true,
      });
      app.offline = true;
      await page.reload();
      await click('Unlock offline entries');
      await click('Log a movement');
      await page.getByText(/Movement saved on this phone/).waitFor();
      const saved = app.file;
      assert.equal(JSON.parse(saved).items.length, 1);
      const approval = await s.elevated(a, a.web, 'closure', randomUUID(), {
        type: 'closure',
        cleanup: false,
      });
      const result = await a.web.send('account/closure', {
        headers: approval.headers,
        body: { operationId: approval.operation, confirm: true, cleanup: false },
      });
      assert.equal(result.status, 200);
      assert.equal(result.body.active, 'removed');
      assert.equal(result.body.devices, 'clear-on-contact');
      assert.equal(app.file, saved);
      assert.ok(app.session);
      app.offline = false;
      await click('Reconnect and sync');
      await button('Sign in').waitFor();
      assert.equal(app.session, undefined);
      assert.equal(app.file, undefined);
      assert.deepEqual(app.posts, []);
      assert.equal(await button('History').count(), 0);
      assert.equal(await button('Get urgent help').count(), 0);
      assert.equal((await client.send('state')).status, 401);
      assert.deepEqual(app.errors, []);
    },
  );

for (const [platform, pregnancy_context] of [
  ['ios', 'uncertain'],
  ['android', 'recent'],
]) {
  test(
    platform +
      ' retains the ' +
      pregnancy_context +
      ' check-in across offline restart and never creates a new episode',
    async (t) => {
      const { a, app, click, page, button } = await isolatedInstall(t, platform, { goal: 'cycle' });
      app.offline = true;
      await page.reload();
      await click('Unlock offline entries');
      await button('Quick check-in').waitFor();
      assert.equal(await button('Log a movement').count(), 0);
      await click('Quick check-in');
      const form = page.getByRole('dialog', { name: 'Quick check-in' });
      await form.locator('select[name=pregnancy_context]').selectOption(pregnancy_context);
      assert.equal(await form.getByLabel('Reduced fetal movement').count(), 0);
      await form
        .getByText(pregnancy_context === 'recent' ? 'Vision changes' : 'Spotting', { exact: true })
        .click();
      await form.getByRole('region', { name: 'Urgent guidance' }).waitFor();
      await click('Save check-in');
      await click('Done');
      const copy = JSON.parse(app.file);
      assert.equal(copy.items.length, 1);
      assert.equal(copy.alert, true);
      assert.equal(copy.items[0].payload.pregnancy_context, pregnancy_context);
      assert.equal(copy.items[0].payload.minimumLevel, 'urgent');
      assert.equal(copy.items[0].episodeId, null);
      assert.equal(app.posts.length, 0);
      app.verified = false;
      await page.reload();
      await click('Unlock offline entries');
      await page.getByText('1 pending').waitFor();
      assert.equal(JSON.parse(app.file).items[0].payload.pregnancy_context, pregnancy_context);
      app.offline = false;
      await click('Reconnect and sync');
      await app.whenStored((book) => book?.items.length === 0);
      assert.equal(app.posts.length, 1);
      assert.equal(app.posts[0].clientEventId, copy.items[0].clientEventId);
      assert.equal(app.posts[0].pregnancy_context, pregnancy_context);
      const current = (await a.web.send('state')).body;
      assert.equal(current.todayLog.pregnancy_context, pregnancy_context);
      assert.equal(current.episode, null);
      assert.equal(current.cycleEnabled, pregnancy_context === 'recent');
      assert.equal(current.safetyNotice.action, 'maternity');
      assert.deepEqual(current.reminderSchedule.items, []);
      assert.deepEqual(app.errors, []);
    },
  );
}

test('losing the connection mid-entry hides cached estimates and keeps screening active before the first upload', async (t) => {
  const { a, app, click, page, button } = await isolatedInstall(t, 'android', { goal: 'cycle' });
  const day = (await a.web.send('state')).body.date;
  assert.equal(
    (await a.web.captured('periods', { start_date: day, flow_intensity: 'light' })).status,
    200,
  );
  await page.reload();
  await page.locator('.ring-number').filter({ hasText: '1' }).waitFor();
  await click('Quick check-in');
  const form = page.getByRole('dialog', { name: 'Quick check-in' });
  await form.locator('select[name=pregnancy_context]').selectOption('uncertain');
  await form.getByLabel('Notes', { exact: true }).fill('An afternoon walk');
  app.offline = true;
  await click('Save check-in');
  await button('Done').waitFor();
  await click('Done');
  await page.locator('.ring-phase').filter({ hasText: 'Estimates paused' }).waitFor();
  assert.deepEqual(app.posts, []);
  assert.equal((await a.web.send('state')).body.cycleEnabled, true);
  await click('Quick check-in');
  assert.equal(await form.getByLabel('Reduced fetal movement').count(), 0);
  await form.getByText('Vision changes', { exact: true }).waitFor();
  await form.getByText('Spotting', { exact: true }).click();
  await form.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await click('Save check-in');
  await click('Done');
  const copy = JSON.parse(app.file);
  assert.equal(copy.items.length, 2);
  assert.equal(copy.items[1].payload.currentOrRecentPregnancy, true);
  assert.equal(copy.items[1].payload.minimumLevel, 'urgent');
  assert.equal(copy.items[1].payload.pregnancy_context, undefined);
  assert.equal(copy.items[1].episodeId, null);
  app.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await app.whenStored((book) => book?.items?.length === 0);
  const after = (await a.web.send('state')).body;
  assert.equal(after.episode, null);
  assert.equal(after.cycleEnabled, false);
  assert.equal(after.safetyNotice.action, 'maternity');
  assert.equal(after.profile.last_period_start, day);
  assert.deepEqual(
    app.posts.map((p) => p.clientEventId),
    copy.items.map((i) => i.clientEventId),
  );
  assert.deepEqual(app.errors, []);
});

test('the signed-out phone shows no tab actions and requests neither the journal nor offline screens', async (t) => {
  const { page, button, app } = await isolatedInstall(t, 'android', {
    signedOut: true,
    links: true,
  });
  const privateCode = () =>
    page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((r) => new URL(r.name).pathname)
        .filter((p) => /\/(?:AppShell|OfflineEntries|CheckIn)-[^/]+\.js$/.test(p)),
    );
  assert.deepEqual(await privateCode(), []);
  await button('Sign in').waitFor();
  assert.equal(await button('Get urgent help').count(), 0);
  assert.equal(await page.getByRole('navigation', { name: 'Main' }).count(), 0);
  assert.deepEqual(await privateCode(), []);
  assert.deepEqual(app.errors, []);
});
test('a missing journal module offers guidance and retry without a Help button or loss of pairing', async (t) => {
  const { page, app, click, button } = await isolatedInstall(t, 'ios');
  const session = app.session;
  const route = '**/assets/AppShell-*.js';
  let attempts = 0;
  await page.route(route, (r) => {
    attempts++;
    return r.abort('failed');
  });
  await page.reload();
  await page.getByRole('heading', { name: 'Can’t open HerSpace' }).waitFor();
  assert.ok(attempts > 0);
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  await page.getByText(/Call local emergency services now/).waitFor();
  await page.unroute(route);
  await click('Try again');
  await button('Quick check-in').waitFor();
  assert.deepEqual(app.session, session);
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('button', { name: 'Get urgent help' })
    .click();
  await page.getByRole('dialog', { name: 'Get urgent help' }).getByRole('alert').waitFor();
  await click('Close');
  assert.deepEqual(app.errors, []);
});

for (const [platform, screen] of [
  ['ios', 'uncertain'],
  ['android', 'recent'],
  ['android', null],
]) {
  test(
    platform +
      ' Homegirl handles a delayed ' +
      (screen ?? 'ordinary') +
      ' check-in without losing or automatically sending a message',
    async (t) => {
      const view = await isolatedInstall(t, platform, { goal: 'cycle' });
      const { a, app, page, button, click } = view;
      const day = (await a.web.send('state')).body.date;
      assert.equal(
        (await a.web.captured('periods', { start_date: day, flow_intensity: 'light' })).status,
        200,
      );
      const { calls } = await speechOwner(t, view);
      await page.reload();
      await page.locator('.ring-number').filter({ hasText: '1' }).waitFor();
      const sent = [];
      page.on('request', (req) => {
        if (/\/api\/(companion\/|conversations\/[^/]+\/reply)/.test(req.url()))
          sent.push(req.url());
      });
      let delayed = true;
      await page.route('**/api/logs', (route) =>
        delayed ? route.abort('connectionfailed') : route.fallback(),
      );
      await click('Quick check-in');
      const form = page.getByRole('dialog', { name: 'Quick check-in' });
      if (screen) await form.locator('select[name=pregnancy_context]').selectOption(screen);
      else await form.getByLabel('Notes', { exact: true }).fill('A walk');
      await click('Save check-in');
      await click('Done');
      await page.getByText(/1 pending · Waiting for connection/).waitFor();
      await click('Homegirl');
      const question = 'When is my next period?';
      const input = page.getByLabel('Your message');
      await input.fill(question);
      const send = button('Send message');
      assert.equal(await send.isDisabled(), !!screen);
      const info = page.getByText(/Waiting for your check-in to sync/);
      if (screen) {
        await info.waitFor();
        assert.equal(await button(begin).count(), 0);
        await input.press('Enter');
        assert.equal(await input.inputValue(), question);
        await input.fill('I am spotting');
        await page.getByRole('alert').filter({ hasText: 'Please get urgent help now' }).waitFor();
        await click('I’ve read this alert');
        await input.fill(question);
        await click('Today');
        await click('Homegirl');
        assert.equal(await input.inputValue(), question);
        await info.waitFor();
        assert.deepEqual(sent, []);
        assert.deepEqual(calls(), []);
        assert.equal((await a.web.send('state')).body.cycleEnabled, true);
        delayed = false;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await app.whenStored((book) => book?.items.length === 0);
        await info.waitFor({ state: 'hidden' });
        assert.equal(await input.inputValue(), question);
        assert.equal((await a.web.send('state')).body.cycleEnabled, screen === 'recent');
      }
      assert.equal(await info.count(), 0);
      await button(begin).waitFor();
      assert.deepEqual(sent, []);
      await click('Send message');
      await page
        .locator('.reply > p')
        .filter({
          hasText: screen === 'uncertain' ? 'estimates are paused' : 'next period is estimated',
        })
        .waitFor();
      assert.equal(sent.length, 1);
      assert.deepEqual(calls(), []);
      assert.equal(await input.inputValue(), '');
      assert.deepEqual(app.errors, []);
    },
  );
}

async function queueAnswer({ click, page }, answer) {
  await click('Quick check-in');
  await page.locator('select[name=pregnancy_context]').selectOption(answer);
  await click('Save check-in');
  await click('Done');
}

test('an unsynced pause hides the earlier prediction in Homegirl without losing the typed question', async (t) => {
  const view = await isolatedInstall(t, 'android', { goal: 'cycle' });
  const { a, app, page, click, button } = view;
  const day = (await a.web.send('state')).body.date;
  assert.equal(
    (await a.web.captured('periods', { start_date: day, flow_intensity: 'light' })).status,
    200,
  );
  await page.reload();
  await click('Homegirl');
  const input = page.getByLabel('Your message');
  await input.fill('When is my next period?');
  await click('Send message');
  const prediction = page
    .locator('.reply > p')
    .filter({ hasText: 'Your next period is estimated' });
  await prediction.waitFor();
  await input.fill('Draft question to keep');
  await click('Today');
  await page.route('**/api/logs', (route) => route.abort('connectionfailed'));
  await queueAnswer(view, 'current');
  await page.getByText('1 pending · Waiting for connection').waitFor();
  await click('Homegirl');
  await page.getByText(/Waiting for your check-in to sync/).waitFor();
  assert.equal(await prediction.count(), 0);
  assert.equal(await input.inputValue(), 'Draft question to keep');
  assert.ok(await button('Send message').isDisabled());
  await page.unroute('**/api/logs');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await app.whenStored((book) => book?.items.length === 0);
  await page.getByText(/This reply used earlier tracking settings/).waitFor();
  assert.equal(await input.inputValue(), 'Draft question to keep');
  assert.ok(await button('Send message').isEnabled());
  assert.equal(await prediction.count(), 0);
  assert.deepEqual(app.errors, []);
});

test('discarding a rejected tracking answer checks the saved context before enabling Homegirl again', async (t) => {
  const view = await isolatedInstall(t, 'ios', { goal: 'cycle' });
  const { app, click, page, button, a } = view;
  await page.route('**/api/logs', (route) =>
    route.fulfill({ status: 409, json: { error: 'Review this entry.' } }),
  );
  await queueAnswer(view, 'uncertain');
  await page.getByText('1 pending · Review needed').waitFor();
  await click('Homegirl');
  await page.getByLabel('Your message').fill('When is my next period?');
  assert.equal(await button('Send message').isDisabled(), true);
  await click('1 pending · Review needed');
  await click('Discard this copy');
  const read = page.waitForResponse((r) => r.url().endsWith('/api/state') && r.ok());
  await click('Confirm discard');
  await read;
  await page.getByText(/Waiting for your check-in to sync/).waitFor({ state: 'hidden' });
  assert.equal(await button('Send message').isEnabled(), true);
  assert.equal(await page.getByLabel('Your message').inputValue(), 'When is my next period?');
  assert.equal(JSON.parse(app.file).items.length, 0);
  assert.equal((await a.web.send('state')).body.todayLog, null);
  assert.deepEqual(app.errors, []);
});

test('a partial upload keeps the stronger pause while the refreshed state is unavailable', async (t) => {
  const view = await isolatedInstall(t, 'android', { goal: 'cycle' });
  const { a, page, app, click, button } = view;
  const day = (await a.web.send('state')).body.date;
  assert.equal(
    (await a.web.captured('periods', { start_date: day, flow_intensity: 'light' })).status,
    200,
  );
  await page.reload();
  await page.locator('.ring-number').filter({ hasText: '1' }).waitFor();
  let allowFirst = false;
  await page.route('**/api/logs', (route) =>
    allowFirst && route.request().postDataJSON().pregnancy_context === 'uncertain'
      ? route.fallback()
      : route.abort('connectionfailed'),
  );
  await queueAnswer(view, 'uncertain');
  await queueAnswer(view, 'recent');
  await page.getByText('2 pending · Waiting for connection').waitFor();
  await page.route('**/api/state', (route) => route.abort('connectionfailed'));
  allowFirst = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await app.whenStored(
    (book) => book.items.length === 1 && book.items[0].payload.pregnancy_context === 'recent',
  );
  await button('Try again').waitFor();
  assert.equal((await a.web.send('state')).body.cycleEnabled, false);
  assert.equal(await page.locator('.ring-phase').innerText(), 'Estimates paused');
  assert.equal(await page.locator('.ring-number').count(), 0);
  await page.unroute('**/api/state');
  await click('Try again');
  await button('Try again').waitFor({ state: 'hidden' });
  await page.unroute('**/api/logs');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  // The last receipt can clear an empty file before the refreshed offline window is saved.
  await app.whenStored((book) => book?.items.length === 0 && !!book.offline);
  assert.equal((await a.web.send('history?kind=log')).body.items.length, 2);
  assert.equal(JSON.parse(app.file).items.length, 0);
  await click('Homegirl');
  await page.getByText(/Waiting for your check-in to sync/).waitFor({ state: 'hidden' });
  await click('Today');
  assert.equal(await page.locator('.ring-phase').innerText(), 'Estimates paused');
  assert.equal((await a.web.send('state')).body.episode, null);
  assert.deepEqual(app.errors, []);
});

test('Homegirl and History can review a saved transcript while waiting for a new screen, and ask again only on request after sync', async (t) => {
  const view = await isolatedInstall(t, 'ios', { goal: 'cycle' });
  const { a, page, button, click, app } = view;
  const speech = await speechOwner(t, view);
  const form = new FormData();
  form.set(
    'audio',
    new Blob([encodeSelection([new Float32Array(16000)], 16000, 0, 1)], { type: 'audio/wav' }),
    'question.wav',
  );
  const payload = new Response(form);
  const result = await a.web.send('companion/voice', {
    body: Buffer.from(await payload.arrayBuffer()),
    headers: { 'Content-Type': payload.headers.get('content-type') },
  });
  assert.equal(result.status, 200);
  assert.equal(speech.calls().length, 1);
  await page.reload();
  await button('Quick check-in').waitFor();
  const pending = '**/api/logs';
  await page.route(pending, (r) => r.abort('connectionfailed'));
  await queueAnswer(view, 'current');
  await page.getByText('1 pending · Waiting for connection').waitFor();
  const requests = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/reply')) requests.push(req.url());
  });
  await click('Homegirl');
  await click('Review message');
  const dialog = page.getByRole('dialog', { name: 'Review message' });
  await dialog.getByLabel('Transcript').fill('When is my next period?');
  await click('Save correction');
  await dialog.getByText('Wait for your check-in to sync before asking again.').waitFor();
  assert.equal(await button('Ask again').count(), 0);
  await click('Done');
  await page.getByText(/Waiting for your check-in to sync/).waitFor();
  assert.equal(await button('Ask again').count(), 0);
  await auditScreen(page, 'light', 'Saved message while waiting to sync');
  await click('Today');
  await click('History');
  await page.getByRole('button', { name: /Conversation ·/ }).click();
  await click('Review message');
  await dialog.getByText('Wait for your check-in to sync before asking again.').waitFor();
  assert.equal(await button('Ask again').count(), 0);
  await page.unroute(pending);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await app.whenStored((book) => book?.items.length === 0);
  await button('Ask again').waitFor();
  assert.deepEqual(requests, []);
  await click('Ask again');
  await page.getByText('Reply saved with this message.').waitFor();
  assert.equal(requests.length, 1);
  const fresh = (await a.web.send('state')).body;
  assert.equal(fresh.episode, null);
  assert.equal(fresh.cycleEnabled, false);
  assert.ok(
    fresh.conversations.some(
      (c) =>
        c.transcript === 'When is my next period?' && c.reply_text.includes('estimates are paused'),
    ),
  );
  assert.equal(speech.calls().length, 1);
  assert.deepEqual(app.errors, []);
});
