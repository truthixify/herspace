import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { installAccessibilityChecks, auditScreen } from '../scripts/check-accessibility.mjs';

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
  await button('Account & privacy').click();
  await button('Sharing choices').click();
  await page.getByRole('button', { name: /Assist with replies/ }).click();
  await page.getByText('OpenAI · terms v1', { exact: true }).waitFor();
  await page.getByText('isolated-model', { exact: true }).waitFor();
  await auditScreen(page, 'light', 'review provider');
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
  await button('Allow this use').click();
  await button('Disconnect Anthropic').waitFor();
  assert.equal((await decisions()).find((c) => c.purpose === 'model').enabled, true);
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /conn_|connection_id|account_digest|user_id/,
  );
  await button('Disconnect Anthropic').click();
  await button('Reauthorize sharing').waitFor();
  assert.equal((await decisions()).find((c) => c.purpose === 'model').enabled, false);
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
    await page.getByRole('button', { name: /Keep an external activity audit/ }).click();
  };
  await review();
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
  await button('Reauthorize sharing').waitFor();
  await context.close();
});
