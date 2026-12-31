import { createHash, X509Certificate } from 'node:crypto';
import { request, createServer as httpServer } from 'node:http';
import { connect } from 'node:net';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';

async function localEngine(t, engine, host, port) {
  const allowed = new Set([host + ':443', 'api.workos.com:443', 'account.box.com:443']);
  const gateway = httpServer((_, res) => res.writeHead(403).end());
  const sockets = new Set();
  gateway.on('connect', (req, client, head) => {
    if (!allowed.has(req.url)) return client.destroy();
    const local = connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) local.write(head);
      local.pipe(client).pipe(local);
    });
    const stop = () => {
      sockets.delete(client);
      client.destroy();
      local.destroy();
    };
    sockets.add(client);
    client.on('error', stop).once('close', stop);
    local.on('error', stop).once('close', stop);
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    gateway.close();
  });
  return engine.launch({
    proxy: { server: 'http://127.0.0.1:' + gateway.address().port },
  });
}
import { harness, secret } from './identity-harness.mjs';

export async function browserService(
  t,
  service,
  standalone = false,
  isolatedAudio = false,
  phoneOrigin,
  engine = 'chrome',
) {
  service ??= await harness(t);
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
  const loseResponse = new Set();
  const front = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url, config.HERSPACE_ACCESS_ORIGIN);
    if (req.headers.host === 'account.box.com') {
      if (
        url.pathname !== '/api/oauth2/authorize' ||
        url.searchParams.get('redirect_uri') !== config.HERSPACE_ACCESS_ORIGIN + '/api/box/callback'
      ) {
        res.writeHead(400).end();
        return;
      }
      const target = new URL(url.searchParams.get('redirect_uri'));
      target.searchParams.set('state', url.searchParams.get('state'));
      const cancel = new URL(target);
      target.searchParams.set('code', secret());
      cancel.searchParams.set('error', 'access_denied');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      return res.end(
        '<!doctype html><a href="' +
          cancel +
          '">Cancel Box</a><a href="' +
          target +
          '">Approve Box</a>',
      );
    }
    if (url.host === 'api.workos.com' || req.headers.host === 'api.workos.com') {
      if (
        url.pathname !== '/user_management/authorize' ||
        url.searchParams.getAll('provider').length !== 1 ||
        url.searchParams.get('provider') !== 'authkit' ||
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
    if (url.pathname.startsWith('/api/')) {
      calls.push(url.pathname);
      if (phoneOrigin === 'ios') req.headers.origin = 'capacitor://localhost';
      if (phoneOrigin === 'android') req.headers.origin = 'https://localhost';
    }
    const upstream = server.address();
    if (!upstream) return res.writeHead(503).end();
    const proxy = request(
      {
        hostname: '127.0.0.1',
        port: upstream.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, 'x-forwarded-proto': 'https' },
      },
      (response) => {
        if (response.statusCode === 200 && loseResponse.delete(url.pathname)) {
          response.resume();
          res.destroy();
          return;
        }
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
        response.on('error', () => res.destroy());
      },
    );
    proxy.on('error', () => res.destroy());
    res.once('close', () => {
      if (!res.writableFinished) proxy.destroy();
    });
    req.pipe(proxy);
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  const local = '127.0.0.1:' + front.address().port;
  const publicKey = new X509Certificate(readFileSync(cert)).publicKey.export({
    type: 'spki',
    format: 'der',
  });
  const pin = createHash('sha256').update(publicKey).digest('base64');
  if (standalone) {
    t.after(async () => {
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
    });

    return {
      ...service,
      calls,
      args: [
        '--ignore-certificate-errors-spki-list=' + pin,
        '--host-resolver-rules=MAP ' + host + ' ' + local + ', MAP * ~NOTFOUND',
      ],
    };
  }
  const browser =
    engine === 'chrome'
      ? await chromium.launch({
          channel: process.env.HERSPACE_TEST_HEADLESS_SHELL === '1' ? undefined : 'chrome',
          args: [
            '--no-proxy-server',
            '--ignore-certificate-errors-spki-list=' + pin,
            ...(isolatedAudio
              ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
              : []),
            '--host-resolver-rules=MAP ' +
              host +
              ' ' +
              local +
              ', MAP account.box.com ' +
              local +
              ', MAP api.workos.com ' +
              local +
              ', MAP * ~NOTFOUND',
          ],
        })
      : await localEngine(t, { firefox, webkit }[engine], host, front.address().port);
  t.after(async () => {
    await browser.close();
    front.closeAllConnections();
    await new Promise((resolve) => front.close(resolve));
  });
  return { ...service, calls, browser, loseResponse };
}
