import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { harness, secret } from './identity-harness.mjs';
import { auditScreen, installAccessibilityChecks } from '../scripts/check-accessibility.mjs';

export async function browserService(t) {
  const service = await harness(t);
  const { server, config, root } = service;
  const host = new URL(config.HERSPACE_ACCESS_ORIGIN).hostname;
  const key = join(root, 'test-key.pem'),
    cert = join(root, 'test-cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=' + host,
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const calls = [];
  const front = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url, config.HERSPACE_ACCESS_ORIGIN);
    if (url.host === 'api.workos.com' || req.headers.host === 'api.workos.com') {
      if (
        url.pathname !== '/user_management/authorize' ||
        url.searchParams.get('redirect_uri') !==
          config.HERSPACE_ACCESS_ORIGIN + '/api/identity/callback'
      ) {
        res.writeHead(400).end();
        return;
      }
      const target = new URL(url.searchParams.get('redirect_uri'));
      target.searchParams.set('state', url.searchParams.get('state'));
      const cancel = new URL(target);
      cancel.searchParams.set('error', 'access_denied');
      target.searchParams.set('code', secret());
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      return res.end(
        '<!doctype html><a href="' + cancel + '">Cancel</a><a href="' + target + '">Approve</a>',
      );
    }
    if (url.pathname.startsWith('/api/')) calls.push(url.pathname);
    const proxy = request(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, 'x-forwarded-proto': 'https' },
      },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    proxy.on('error', () => res.destroy());
    req.pipe(proxy);
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  const local = '127.0.0.1:' + front.address().port;
  const browser = await chromium.launch({
    channel: 'chrome',
    args: [
      '--no-proxy-server',
      '--host-resolver-rules=MAP ' +
        host +
        ' ' +
        local +
        ', MAP api.workos.com ' +
        local +
        ', MAP * ~NOTFOUND',
    ],
  });
  t.after(async () => {
    await browser.close();
    front.closeAllConnections();
    await new Promise((resolve) => front.close(resolve));
  });
  return { ...service, calls, browser };
}
test('the release browser can cancel, restart and return through an isolated HTTPS authorization service', async (t) => {
  const { config, fields, browser, calls } = await browserService(t);
  for (const width of [375, 820, 1440]) {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: { width, height: 850 },
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.name));
    await installAccessibilityChecks(page);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const link = (name) => page.getByRole('link', { name, exact: true });
    const base = config.HERSPACE_ACCESS_ORIGIN;
    await page.goto(base + '/app');
    await button('Start privately').waitFor();
    await auditScreen(page, 'light', 'verification-' + width);
    await button('Use evening dark theme').click();
    await auditScreen(page, 'dark', 'verification-dark-' + width);
    await button('Start privately').click();
    await link('Cancel').click();
    await page.getByText(/Sign-in cancelled/).waitFor();
    assert.equal(page.url(), base + '/app');
    const initial = fields.exchanges;
    await button('Reconnect my account').click();
    await link('Approve').click();
    await page.getByText(/account was verified/).waitFor();
    assert.equal(page.url(), base + '/app');
    assert.equal(fields.exchanges, initial + 1);
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    assert.doesNotMatch(
      storage,
      /verifier|attempt|proof|expires|session_|user_|code_verifier|refresh.token|access.token|deviceId/,
    );
    assert.ok(!calls.includes('/api/state'));
    assert.equal(await page.locator('input,textarea').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
});
