import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { installAccessibilityChecks, auditScreen } from '../scripts/check-accessibility.mjs';
import { daily } from './daily-harness.mjs';

test('optional setup separates uses, keeps dismissals across renewal and brings back only changed terms', async (t) => {
  const { qualify, withPartners } = await import('./partner-harness.mjs');
  const { page, click, button, close, db, s, prepared } = await daily(
    t,
    { declineSharing: false },
    { width: 320, height: 640 },
    async ({ s, a }) => {
      const p = await withPartners(s, a);
      assert.equal((await qualify(s, [p.settings])).issues, 0);
      return p;
    },
  );
  const setup = page.getByRole('region', { name: 'Optional setup' });
  const row = (name) => setup.getByRole('button', { name });
  const events = () =>
    db
      .prepare('SELECT purpose,granted FROM consent_events ORDER BY id')
      .all()
      .map((e) => [e.purpose, e.granted]);
  const features = row('Optional features');
  assert.equal(await features.getAttribute('aria-expanded'), 'false');
  await features.click();
  assert.equal(await features.getAttribute('aria-expanded'), 'true');
  await row(/Assist with replies/).waitFor();
  await auditScreen(page, 'light', 'Optional setup on a small phone');
  assert.equal(await setup.locator('.setup-option').count(), 5);
  assert.deepEqual(events(), []);
  await row(/Use voice/).click();
  await page.getByText('What Deepgram receives').waitFor();
  await click('Decline this use');
  await row(/Use voice/).waitFor({ state: 'hidden' });
  assert.deepEqual(events(), [['voice', 0]]);
  await row(/Assist with replies/).click();
  await page.getByText('What OpenAI receives').waitFor();
  await page.getByText('Isolated test retention.', { exact: true }).waitFor();
  assert.deepEqual(prepared.requests(), []);
  await click('Allow this use');
  await row(/Use reviewed results in replies/).waitFor();
  assert.equal(await row(/Remember reviewed results/).count(), 0);
  assert.deepEqual(events(), [
    ['voice', 0],
    ['model', 1],
  ]);
  await row(/Use reviewed results in replies/).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Not now' }).click();
  await row(/Use reviewed results in replies/).waitFor({ state: 'hidden' });
  await row('Not now').click();
  await setup.waitFor({ state: 'hidden' });
  const marker = await page.evaluate(() => localStorage.getItem('herspace-setup-seen'));
  assert.match(marker, /^[a-f0-9]{64}(,[a-f0-9]{64})*$/);
  for (const item of await prepared.decisions()) assert.ok(!marker.includes(item.approval));
  for (const role of prepared.roles) {
    role.review = randomUUID();
    role.version++;
    role.approvedAt = new Date().toISOString();
  }
  assert.equal((await qualify(s, [prepared.settings])).issues, 0);
  await page.reload();
  await button('Quick check-in').waitFor();
  assert.equal(await setup.count(), 0);
  const model = prepared.roles.find((r) => r.role === 'llm');
  model.retention = 'Only during this test.';
  model.version++;
  assert.equal((await qualify(s, [prepared.settings])).issues, 0);
  await page.reload();
  await row(/Assist with replies.*Review changes/).waitFor();
  assert.equal(await setup.locator('.setup-option').count(), 1);
  await click('Homegirl');
  const draft = page.getByLabel('Your message');
  await draft.fill('Do not send this draft.');
  await click('Review reply sharing');
  const dialog = page.getByRole('dialog', { name: 'Assist with replies?' });
  await dialog.getByText(model.retention).waitFor();
  await dialog
    .getByText(/how long data stays/i)
    .first()
    .waitFor();
  await click('Reauthorize sharing');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await draft.inputValue(), 'Do not send this draft.');
  assert.equal(await button('Review reply sharing').count(), 0);
  assert.equal(await page.locator('.my-message').count(), 0);
  assert.deepEqual(events(), [
    ['voice', 0],
    ['model', 1],
    ['model', 1],
  ]);
  assert.deepEqual(prepared.requests(), []);
  await close();
});

test('an authenticated owner sees unavailable and declined separately in both sharing and private diagnostics', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { web } = await s.account();
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  assert.equal((await web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  assert.equal(
    (await web.send('consents/box', { method: 'PUT', body: { granted: false, version: 1 } }))
      .status,
    200,
  );
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  await context.addCookies([
    {
      name: '__Host-herspace_device',
      value: web.token,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
      url,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(6300);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  await page.goto(url + '/app');
  await button('Account & privacy').click();
  await button('Sharing choices').click();
  await page.getByRole('button', { name: /Store and sync reports/ }).click();
  const facts = page.locator('.privacy-info.service-facts');
  await facts.getByText('Off · declined', { exact: true }).waitFor();
  await facts.getByText('Unavailable', { exact: true }).waitFor();
  await facts.getByText('No evidence of delivery').waitFor();
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /connection failed|saved to box|live fly sprite/i,
  );
  await auditScreen(page, 'light', 'sharing off');
  await page.reload();
  await button('Account & privacy').click();
  await page.getByText('Advanced connection details').click();
  await button('Inspect Sprite').click();
  const panel = page.locator('.diagnostics');
  await panel.getByText('Server mode · Live', { exact: true }).waitFor();
  await panel.getByText(/Box · box · Off · declined · Unavailable/).click();
  await panel.getByText('No requests recorded', { exact: true }).first().waitFor();
  assert.equal(await panel.locator('.service-facts').count(), 7);
  assert.doesNotMatch(
    await panel.innerText(),
    /live fly sprite|connection failed|raw provider API keys|simulated|\.invalid|Bearer /i,
  );
  await auditScreen(page, 'light', 'redacted inspector');
  assert.deepEqual(errors, []);
  await context.close();
});

test('an owner reviews the actual model and must reapprove a changed recipient before use', async (t) => {
  const { withPartners, qualify } = await import('./partner-harness.mjs');
  const s = await browserService(t, await privateServices(t));
  const a = await s.account();
  const { settings, roles, write, requests, decisions } = await withPartners(s, a);
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  assert.equal((await qualify(s, [settings])).issues, 0);
  assert.equal((await a.web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  await context.addCookies([
    {
      name: '__Host-herspace_device',
      value: a.web.token,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
      url,
    },
  ]);
  const page = await context.newPage();
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(url + '/app');
  const writes = [];
  await button('Quick check-in').waitFor();
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'PUT' && path.startsWith('/api/consents/')) writes.push(path);
  });
  await button('Get urgent help').click();
  const help = page.getByRole('dialog', { name: 'Get urgent help' });
  await help.getByRole('alert').waitFor();
  await help.getByText('App support', { exact: true }).click();
  await help.getByText(/no error reference/).waitFor();
  await button('Close').click();
  await button('Account & privacy').click();
  assert.equal(await button('Get help').count(), 0);
  const account = page.getByRole('dialog', { name: 'Account & privacy' });
  await account.waitFor();
  assert.equal(await account.locator('button[aria-label="Get urgent help"]').count(), 0);
  assert.equal(await page.locator('dialog[open]').count(), 1);
  await button('Sharing choices').click();
  const panel = page.getByRole('dialog', { name: 'Sharing choices' });
  await panel.waitFor();
  assert.doesNotMatch(await panel.innerText(), /Server mode|terms v|Latest job/);
  const row = panel.getByRole('listitem').filter({ hasText: 'Assist with replies' });
  await row.getByText('Off', { exact: true }).waitFor();
  const approve = row.getByRole('button', { name: 'Approve', exact: true });
  await page.setViewportSize({ width: 375, height: 460 });
  for (const dismiss of ['Cancel', 'Escape', 'Close']) {
    await approve.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await approve.focus();
    const position = await page
      .locator('dialog[open] .sheet-body')
      .evaluate((node) => node.scrollTop);
    assert.ok(position > 0);
    await approve.click();
    await button('Allow this use').waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 1);
    if (dismiss === 'Escape') await page.keyboard.press('Escape');
    else await button(dismiss).click();
    await panel.waitFor();
    assert.equal(await approve.evaluate((node) => node === document.activeElement), true);
    assert.equal(
      await page.locator('dialog[open] .sheet-body').evaluate((node) => node.scrollTop),
      position,
    );
    assert.deepEqual(writes, []);
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await panel.getByRole('button', { name: /Assist with replies/ }).click();
  await page.getByText('OpenAI · terms v1', { exact: true }).waitFor();
  await page.getByText('isolated-model', { exact: true }).waitFor();
  await auditScreen(page, 'light', 'review provider');
  await button('Approve').click();
  await button('Allow this use').waitFor();
  assert.deepEqual(writes, []);
  const model = roles.find((r) => r.role === 'llm');
  model.version++;
  model.model = 'other-reviewed-model';
  model.provider = 'anthropic';
  write();
  assert.equal((await qualify(s, [settings])).issues, 0);
  await button('Allow this use').click();
  await page.getByText('Anthropic · terms v2', { exact: true }).waitFor();
  assert.equal((await decisions()).find((c) => c.purpose === 'model').enabled, false);
  await page.getByText('other-reviewed-model', { exact: true }).waitFor();
  await button('Approve').click();
  await button('Allow this use').click();
  await button('Disconnect Anthropic').waitFor();
  assert.equal((await decisions()).find((c) => c.purpose === 'model').enabled, true);
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /conn_|connection_id|account_digest|user_id/,
  );
  await button('Disconnect Anthropic').click();
  await button('Reauthorize').click();
  await button('Reauthorize sharing').waitFor();
  await button('Cancel').click();
  await panel.getByRole('button', { name: /Assist with replies/ }).click();
  assert.equal((await decisions()).find((c) => c.purpose === 'model').enabled, false);
  assert.deepEqual(writes, Array(3).fill('/api/consents/model'));
  model.version++;
  model.provider = 'openai';
  model.model = 'fresh-model';
  model.removal = 'New instructions for future approvals.';
  write();
  assert.equal((await qualify(s, [settings])).issues, 0);
  await button('All sharing choices').click();
  await button('Refresh choices').click();
  await panel.getByRole('button', { name: /Assist with replies/ }).click();
  await page.getByText('OpenAI · terms v3', { exact: true }).waitFor();
  await page.getByText(/Since your last approval.*recipient.*remove copies/).waitFor();
  await button('Past approvals and copies').click();
  const past = page.locator('dl').filter({ hasText: 'Retention at approval' });
  await past.getByText('Anthropic · terms v2', { exact: true }).waitFor();
  await past.getByText('Isolated test removal.', { exact: true }).waitFor();
  await past.getByText('Turned off', { exact: true }).waitFor();
  await past.getByText('None recorded', { exact: true }).waitFor();
  assert.doesNotMatch(await past.innerText(), /conn_|fresh-model|New instructions|organization_id/);
  await auditScreen(page, 'light', 'past sharing terms');
  await button('Hide past approvals').click();
  assert.equal(await past.count(), 0);
  assert.deepEqual(requests(), []);
  await context.close();
});

test('audit status distinguishes acceptance from a matched receipt with no activity text or identifiers in the UI', async (t) => {
  const { withPartners, qualify } = await import('./partner-harness.mjs');
  const { secret } = await import('./identity-harness.mjs');
  const s = await browserService(t, await privateServices(t));
  s.config.WORKOS_AUDIT_STREAM_SOURCE = 'isolated';
  s.config.WORKOS_AUDIT_STREAM_SECRET = secret();
  const a = await s.account();
  const p = await withPartners(s, a);
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  const role = p.roles.find((r) => r.role === 'workos');
  p.write(p.roles, {
    ['/v1/gateway/custom_api/' + role.connection + '/audit_logs/events']: {
      status: 201,
      body: { success: true },
    },
  });
  assert.equal((await qualify(s, [p.settings])).issues, 0);
  assert.equal((await a.web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  });
  await context.addCookies([
    {
      name: '__Host-herspace_device',
      value: a.web.token,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
      url,
    },
  ]);
  const page = await context.newPage();
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const review = async () => {
    await page.goto(url + '/app');
    await button('Account & privacy').click();
    await button('Sharing choices').click();
    await page
      .getByRole('dialog', { name: 'Sharing choices' })
      .getByRole('button', { name: /Keep an external activity audit/ })
      .click();
  };
  await review();
  await button('Approve').click();
  await button('Allow this use').click();
  await button('Disconnect WorkOS Audit Logs').waitFor();
  const saved = await a.web.send('vault/visit-brief', {
    method: 'POST',
    body: { saveToBox: false },
  });
  assert.equal(saved.status, 200);
  await review();
  await page
    .getByText('Provider accepted the request · delivery unverified', { exact: true })
    .waitFor();
  const event = { ...p.requests()[0].body.event, id: randomUUID() };
  const result = await s.perform('/api/integrations/workos/audit', {
    navigation: true,
    body: [{ source: 'isolated', timestamp: new Date().toISOString(), event }],
    headers: { authorization: 'Bearer ' + s.config.WORKOS_AUDIT_STREAM_SECRET },
  });
  assert.equal(result.body.matched, 1);
  await button('Check latest job').click();
  await page.getByText('Confirmed by matching a WorkOS event', { exact: true }).waitFor();
  const content = await page.locator('body').innerText();
  for (const hidden of [
    event.actor.id,
    event.targets[0].id,
    event.id,
    saved.body.record.filename,
    role.connection,
  ])
    assert.ok(!content.includes(hidden));
  await auditScreen(page, 'light', 'audit status');
  await button('Disconnect WorkOS Audit Logs').click();
  await button('Reauthorize').click();
  await button('Reauthorize sharing').waitFor();
  await context.close();
});
