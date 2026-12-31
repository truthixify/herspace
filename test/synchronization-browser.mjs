import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { daily } from './daily-harness.mjs';
import { isolatedInstall } from './installed-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

async function original(a, device) {
  const { episodeId } = (await a.web.send('state')).body;
  const occurred = new Date(Date.now() - 3 * 86400000);
  occurred.setUTCHours(0, 5, 0, 0);
  const text = randomUUID();
  const r = await device.captured('logs', {
    episodeId,
    occurredAt: occurred.toISOString(),
    timeZone: 'Pacific/Honolulu',
    pain_level: 1,
    free_text: text,
  });
  assert.equal(r.status, 200);
  return { text, path: 'history/log/' + r.body.log.id, day: r.body.log.log_date };
}
const corrected = async (peer, path, revision, body) => {
  const r = await peer.send(path, {
    method: 'PATCH',
    body,
    headers: { 'If-Match': '"' + revision + '"', 'Idempotency-Key': randomUUID() },
  });
  assert.equal(r.status, 200);
  return r.body;
};
async function openItem({ page, click }, text) {
  await click('History');
  await page.locator('dialog .rights-menu button', { hasText: text }).click();
  await page.getByText(/Pacific\/Honolulu · Version 1/).waitFor();
}
test('returning from a lost stream refreshes the selected entry even if its day differs from the recording instant', async (t) => {
  const first = await daily(t);
  const { a, page, context } = first;
  const other = a.client('android');
  const { text, path, day } = await original(a, other);
  await openItem(first, text);
  await context.setOffline(true);
  const revised = randomUUID();
  const updated = await corrected(other, path, 1, { free_text: revised });
  assert.equal(updated.item.localDate, day);
  assert.equal(await page.getByText(revised, { exact: true }).count(), 0);
  const network = [];
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname;
    if (response.ok() && ['/api/events', '/api/state', '/api/' + path].includes(pathname))
      network.push(pathname);
  });
  await context.setOffline(false);
  await page.getByText(revised, { exact: true }).waitFor();
  await page.getByText(/Pacific\/Honolulu · Version 2/).waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  assert.ok(network.includes('/api/events'));
  assert.ok(network.includes('/api/state'));
  assert.ok(network.includes('/api/' + path));
  const saved = (await other.send(path)).body;
  assert.equal(saved.localDate, day);
  assert.equal(saved.revision, 2);
  await first.close();
});

test('a native bridge retains pending edits through a stream refresh, merges explicitly and retries a lost correction response once', async (t) => {
  const native = await isolatedInstall(t, 'ios');
  const { a, app, page, click, s } = native;
  const { text, path, day } = await original(a, a.web);
  await openItem(native, text);
  await click('Edit entry');
  const personal = randomUUID();
  const notes = page.getByLabel('Notes', { exact: true });
  await notes.fill(personal);
  await click('Review changes');
  const separate = randomUUID();
  await corrected(a.web, path, 1, { free_text: separate, energy_level: 4 });
  await page.evaluate(() => window.dispatchEvent(new Event('herspace-resume')));
  await click('Save correction');
  await page.getByText(/This entry changed while/).waitFor();
  await page.getByText(separate, { exact: true }).waitFor();
  assert.equal(await notes.inputValue(), personal);
  await auditScreen(page, 'light', 'Check-in comparison');
  await click('Review my edits on this version');
  assert.equal(await notes.inputValue(), personal);
  assert.equal(await page.locator('[name=energy_level]').inputValue(), '4');
  await click('Review changes');
  const seen = [];
  s.effects.intercept = async (response, url, opts) => {
    if (url.pathname === '/api/' + path && opts.method === 'PATCH') {
      const ack = await response.clone().json();
      seen.push([new Headers(opts.headers).get('idempotency-key'), ack.receipt?.replayed]);
      if (seen.length === 1) {
        await response.arrayBuffer();
        throw new TypeError('Connection lost after commit');
      }
    }
    return response;
  };
  await click('Save correction');
  await page.getByText(/Correction saved/).waitFor();
  assert.equal(seen.length, 2);
  assert.ok(seen[0][0]);
  assert.equal(seen[0][0], seen[1][0]);
  assert.deepEqual(
    seen.map((x) => x[1]),
    [false, true],
  );
  const saved = (await a.web.send(path)).body;
  assert.equal(saved.localDate, day);
  assert.equal(saved.revision, 3);
  assert.equal(saved.value.energy_level, 4);
  assert.equal(saved.value.free_text, personal);
  assert.deepEqual(app.errors, []);
});

for (const decision of ['sync', 'discard']) {
  test(
    'sign out with pending work can be cancelled before explicit ' +
      decision +
      ' and only ends this device',
    async (t) => {
      const { a, client, app, page, button, click } = await isolatedInstall(
        t,
        decision === 'sync' ? 'ios' : 'android',
        { links: decision === 'sync' },
      );
      const other = a.client('web');
      const original = await a.web.captured('logs', {
        episodeId: (await a.web.send('state')).body.episodeId,
        pain_level: 2,
      });
      assert.equal(original.status, 200);
      const sent = [];
      page.on('request', (request) => {
        if (request.url().endsWith('/api/session/logout')) sent.push(request.method());
      });
      app.offline = true;
      await click('Quick check-in');
      await click('Record no pain');
      await click('Save check-in');
      await click('Done');
      const pending = JSON.parse(app.file).items;
      assert.equal(pending.length, 1);
      await click('Account & privacy');
      await click('Sign out');
      await button('Sync now').waitFor();
      await button('Discard and sign out').waitFor();
      await click('Cancel');
      await button('Sign out').waitFor();
      assert.equal((await client.send('state')).status, 200);
      assert.deepEqual(JSON.parse(app.file).items, pending);
      assert.deepEqual(sent, []);
      await click('Sign out');
      if (decision === 'sync') {
        app.offline = false;
        await click('Sync now');
        await button('Confirm sign out').waitFor();
        assert.equal(JSON.parse(app.file).items.length, 0);
        assert.equal(app.posts.length, 1);
        assert.equal(app.posts[0].clientEventId, pending[0].clientEventId);
        await click('Confirm sign out');
      } else {
        await page.route('**/api/session/logout', (route) => route.continue());
        await click('Discard and sign out');
      }
      await page.getByText(/Signed out on this device/).waitFor();
      assert.deepEqual(sent, ['POST']);
      assert.equal(app.file, undefined);
      assert.equal(app.session, undefined);
      assert.equal(await button('History').count(), 0);
      assert.equal((await client.send('state')).status, 401);
      const history = await other.send('history?kind=log');
      assert.equal(history.status, 200);
      assert.equal(history.body.items.length, decision === 'sync' ? 2 : 1);
      assert.ok(history.body.items.some((i) => i.id === original.body.log.id));
      assert.equal((await a.web.send('state')).status, 200);
      assert.deepEqual(app.errors, []);
    },
  );
}

test('losing the reply to a submitted message keeps its text through History and never resends on reconnect', async (t) => {
  const { s, a, context, page, click, button, close } = await daily(t);
  const message = 'How can I prepare for a visit? ' + randomUUID();
  let requests = 0;
  s.effects.intercept = async (response, url) => {
    if (url.pathname === '/api/companion/chat' && response.ok) {
      requests++;
      await response.arrayBuffer();
      throw new TypeError('Lost reply');
    }
    return response;
  };
  await click('Homegirl');
  const input = page.getByLabel('Your message');
  await input.fill(message);
  await click('Send message');
  await page.getByText(/Your message may have arrived/).waitFor();
  assert.equal(await input.inputValue(), message);
  assert.ok(await button('Send message').isDisabled());
  assert.ok(
    await page.evaluate(
      () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    ),
  );
  await auditScreen(page, 'light', 'Interrupted message');
  await context.setOffline(true);
  await context.setOffline(false);
  await click('Check History');
  const history = page.getByRole('dialog', { name: 'History' });
  await history
    .locator('button', { hasText: message.slice(0, 25) })
    .first()
    .waitFor();
  await history.getByRole('button', { name: 'Close', exact: true }).click();
  await click('Homegirl');
  assert.equal(await input.inputValue(), message);
  assert.ok(await button('Send message').isDisabled());
  await click('Discard draft');
  assert.equal(await input.inputValue(), '');
  assert.equal(requests, 1);
  const past = await a.web.send('history?kind=conversation');
  assert.equal(past.body.items.filter((r) => r.value.transcript === message).length, 1);
  assert.equal(
    await page.evaluate(
      () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    ),
    false,
  );
  await close();
});

test('losing a report response asks for a Vault check and reconnection does not resubmit the file', async (t) => {
  const { s, a, context, page, click, close } = await daily(t);
  let n = 0;
  s.effects.intercept = async (response, url) => {
    if (url.pathname === '/api/vault/local' && response.ok) {
      n++;
      await response.arrayBuffer();
      throw new TypeError('Lost report confirmation');
    }
    return response;
  };
  const name = randomUUID() + '.txt';
  await click('Vault');
  await click('Add a private report');
  const bytes = Buffer.from('Visit notes ' + randomUUID());
  await page.getByLabel('Choose a report', { exact: true }).setInputFiles({
    name,
    mimeType: 'text/plain',
    buffer: bytes,
  });
  await click('Keep in my private space');
  await page.getByText(/Check Vault for a saved copy before retrying/).waitFor();
  await context.setOffline(true);
  await context.setOffline(false);
  const dialog = page.getByRole('dialog', { name: 'Add a private report' });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const row = page.locator('button.open-record').filter({ hasText: name });
  await row.click();
  assert.equal(await row.count(), 1);
  const opened = page.getByRole('dialog');
  await opened.getByText(name, { exact: true }).waitFor();
  assert.equal(await opened.locator('.record-text').textContent(), bytes.toString());
  assert.equal(n, 1);
  const saved = await a.web.send('state');
  assert.equal(saved.body.records.filter((x) => x.filename === name).length, 1);
  await close();
});

test('the personal service can stop with an open timeline and recover a missed revision without browser online events', async (t) => {
  const first = await daily(t);
  const { a, page, s } = first;
  const other = a.client('ios');
  const { text, path, day } = await original(a, other);
  await openItem(first, text);
  const lost = Promise.withResolvers();
  const continueConnection = Promise.withResolvers();
  let skip = true;
  t.after(() => continueConnection.resolve());
  s.effects.intercept = async (response, url) => {
    if (url.pathname === '/api/events' && skip) {
      skip = false;
      await response.body.cancel();
      lost.resolve();
      await continueConnection.promise;
      throw new TypeError('Interrupted stream');
    }
    return response;
  };
  await a.service.stop();
  await a.service.start();
  await lost.promise;
  const changed = randomUUID();
  const updated = await corrected(other, path, 1, { free_text: changed });
  assert.equal(updated.item.localDate, day);
  assert.equal(await page.getByText(changed, { exact: true }).count(), 0);
  const state = page.waitForResponse((r) => r.ok() && new URL(r.url()).pathname === '/api/state');
  continueConnection.resolve();
  await state;
  await page.getByText(changed, { exact: true }).waitFor();
  await page.getByText(/Pacific\/Honolulu · Version 2/).waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  await first.close();
});

test('an inconsistent correction receipt cannot announce success or create a second revision on manual retry', async (t) => {
  const first = await daily(t);
  const { a, page, s, click, close } = first;
  const { text, path } = await original(a, a.client('ios'));
  await openItem(first, text);
  await click('Edit entry');
  const newValue = randomUUID();
  await page.getByLabel('Notes', { exact: true }).fill(newValue);
  const replies = [];
  s.effects.intercept = async (response, url, opts) => {
    if (url.pathname === '/api/' + path && opts.method === 'PATCH' && response.ok) {
      const body = await response.clone().json();
      replies.push(body.receipt);
      if (replies.length === 1) {
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        await response.body.cancel();
        return Response.json(
          { ...body, receipt: { ...body.receipt, entryId: randomUUID() } },
          { headers },
        );
      }
    }
    return response;
  };
  await click('Review changes');
  await click('Save correction');
  await page.getByText(/Couldn’t confirm the new version/).waitFor();
  assert.equal(await page.getByText(/Correction saved/).count(), 0);
  assert.equal(await page.getByLabel('Notes', { exact: true }).inputValue(), newValue);
  await click('Save correction');
  await page.getByText(/Correction saved/).waitFor();
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[1], { ...replies[0], replayed: true });
  assert.equal((await a.web.send(path)).body.revision, 2);
  await close();
});

test('a protected erase failure after confirmed logout closes the private view and requires cleanup before sign-in', async (t) => {
  const { a, client, page, button, click, app } = await isolatedInstall(t, 'ios', { links: true });
  assert.ok(app.file);
  await click('Account & privacy');
  await click('Sign out');
  app.full = true;
  await click('Confirm sign out');
  await page.getByRole('heading', { name: 'Finish disconnecting this device' }).waitFor();
  await page.getByText(/Protected data may remain/).waitFor();
  assert.equal((await client.send('state')).status, 401);
  assert.equal((await a.web.send('state')).status, 200);
  assert.equal(await button('History').count(), 0);
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('Sign in').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  assert.ok(app.file);
  assert.equal(app.session, undefined);
  app.full = false;
  await click('Try again');
  await button('Sign in').waitFor();
  assert.equal(app.file, undefined);
  assert.equal(await button('Quick check-in').count(), 0);
  assert.deepEqual(app.errors, []);
});

test('an incomplete check-in receipt keeps the local answer private and retries the same save exactly once', async (t) => {
  const { s, a, click, button, page, app } = await isolatedInstall(t, 'ios', { goal: 'cycle' });
  const written = [];
  s.effects.intercept = async (response, url, options) => {
    if (url.pathname !== '/api/logs' || options.method !== 'POST' || !response.ok) return response;
    const reply = await response.json();
    written.push(reply.receipt);
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    if (written.length === 1) reply.log.free_text = '';
    return Response.json(reply, { headers, status: response.status });
  };
  const note = 'Took a walk at dusk';
  await click('Quick check-in');
  await page.locator('select[name=pregnancy_context]').selectOption('uncertain');
  await page.getByLabel('Notes', { exact: true }).fill(note);
  await click('Record no pain');
  await click('Save check-in');
  await click('Done');
  const strip = page.locator('.pending-strip');
  await strip.getByText(/1 pending · Save not confirmed/).waitFor();
  assert.doesNotMatch(await strip.innerText(), /pregnan|walk|Pain/i);
  const pending = JSON.parse(app.file).items;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].payload.free_text, note);
  assert.equal(pending[0].payload.pregnancy_context, 'uncertain');
  await click('1 pending · Save not confirmed');
  const dialog = page.getByRole('dialog', { name: 'Saved on this phone' });
  await dialog.getByText(/check the same entry/i).waitFor();
  const words = await dialog.innerText();
  for (const text of ['Not sure if I’m pregnant', note, 'Pain 0/10'])
    assert.ok(words.includes(text));
  await auditScreen(page, 'light', 'Unconfirmed observation on this device');
  await click('Sync now');
  await app.whenStored((book) => book?.items.length === 0);
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await button('1 pending · Save not confirmed').count(), 0);
  assert.deepEqual(
    written.map((r) => r.replayed),
    [false, true],
  );
  assert.equal(written[0].clientEventId, pending[0].clientEventId);
  assert.equal(written[0].entryId, written[1].entryId);
  assert.equal(written[0].receivedAt, written[1].receivedAt);
  assert.deepEqual(app.posts[0], app.posts[1]);
  const saved = (await a.web.send('history?kind=log')).body.items;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].value.free_text, note);
  assert.equal(saved[0].value.pregnancy_context, 'uncertain');
  assert.equal(saved[0].occurredAt, pending[0].occurredAt);
  assert.deepEqual(app.errors, []);
});
