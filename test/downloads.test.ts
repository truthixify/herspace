import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, it, expect } from 'vitest';
import { serveWeb, sendError } from '../src/server/http.js';

const bytes = Buffer.from('package transport fixture only');
const android = {
  sha256: createHash('sha256').update(bytes).digest('hex'),
  bytes: bytes.length,
  signerSha256: 'b'.repeat(64),
  signatureVerified: true,
  minSdk: 26,
  installVerified: true,
};
const release = {
  version: '1.2.3',
  build: 12,
  appId: 'xyz.herspace.app',
  revision: 'a'.repeat(40),
  android,
};
let directory: string;
let origin: string;
const app = createServer(
  (req, res) =>
    void serveWeb(directory, req.url ?? '/', res, req.method === 'HEAD', directory).catch((error) =>
      sendError(res, error),
    ),
);
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'site-fixture-'));
  writeFileSync(join(directory, 'index.html'), '<main>HerSpace</main>');
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const address = app.address();
  if (!address || typeof address === 'string') throw new Error('Need a loopback URL.');
  origin = 'http://127.0.0.1:' + address.port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});
function manifest(input: object) {
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(input));
}
const get = (path = '/download/manifest.json', method = 'GET') => fetch(origin + path, { method });
const apk = '/download/herspace.apk';
const closed = async () => {
  expect(await (await get()).json()).toEqual({ android: null, testFlight: null });
  expect((await get(apk)).status).toBe(404);
  expect((await get(apk, 'HEAD')).status).toBe(404);
};
it('resolves direct navigation to public and app shells and withholds private caching and artifact files', async () => {
  for (const route of ['/', '/how-it-works', '/privacy', '/download', '/app', '/app/']) {
    const page = await get(route);
    expect(await page.text()).toContain('HerSpace');
    if (route.startsWith('/app')) expect(page.headers.get('cache-control')).toContain('no-store');
  }
  for (const name of ['release.ipa', 'herspace.aab', 'other.apk', 'manifest.toml', 'secret.db']) {
    writeFileSync(join(directory, name), 'private');
    expect((await get('/download/' + name)).status).toBe(404);
    expect((await get('/' + name)).status).toBe(404);
  }
});
it('hides missing, incomplete, malformed, untested, mismatched and unverified artifacts', async () => {
  await closed();
  manifest(release);
  await closed();
  writeFileSync(join(directory, 'herspace.apk'), Buffer.alloc(bytes.length));
  await closed();
  writeFileSync(join(directory, 'herspace.apk'), bytes);
  writeFileSync(join(directory, 'manifest.json'), '{');
  await closed();
  for (const changes of [
    { signatureVerified: false },
    { installVerified: false },
    { minSdk: 25 },
    { signerSha256: 'bad' },
    { bytes: bytes.length - 1 },
    { sha256: 'c'.repeat(64) },
  ]) {
    manifest({ ...release, android: { ...android, ...changes } });
    await closed();
  }
  manifest({ ...release, appId: 'xyz.sample.app' });
  await closed();
});
it('reads a checked file once for each response, filters the manifest and serves exact attachment bytes', async () => {
  writeFileSync(join(directory, 'herspace.apk'), bytes);
  manifest({ ...release, privateField: 'withheld' });
  const result = await get();
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).toEqual({
    android: {
      version: release.version,
      build: 12,
      bytes: bytes.length,
      minSdk: 26,
      sha256: android.sha256,
    },
    testFlight: null,
  });
  const head = await get(apk, 'HEAD');
  expect(head.headers.get('content-length')).toBe(String(bytes.length));
  expect(head.body).toBeNull();
  const file = await get(apk);
  expect(file.headers.get('content-disposition')).toBe('attachment; filename="herspace.apk"');
  expect(file.headers.get('content-type')).toBe('application/vnd.android.package-archive');
  expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
  writeFileSync(join(directory, 'herspace.apk'), 'changed');
  await closed();
});
it('rejects symbolic links and limits invitations to tested, current TestFlight addresses', async () => {
  writeFileSync(join(directory, 'other'), bytes);
  symlinkSync(join(directory, 'other'), join(directory, 'herspace.apk'));
  manifest(release);
  await closed();
  const invite = {
    url: 'https://testflight.apple.com/join/abc123',
    expiresAt: '2100-01-01T00:00:00Z',
    installVerified: true,
  };
  for (const changes of [
    { installVerified: false },
    { expiresAt: '2020-01-01T00:00:00Z' },
    { url: 'https://example.org/join/abc123' },
  ]) {
    manifest({ ...release, testFlight: { ...invite, ...changes } });
    await closed();
  }
  manifest({ ...release, testFlight: invite });
  expect(await (await get()).json()).toEqual({
    android: null,
    testFlight: { url: invite.url, version: release.version, build: 12 },
  });
});

it('withholds both channels from a rehearsal even if its local install checks passed', async () => {
  writeFileSync(join(directory, 'herspace.apk'), bytes);
  const testFlight = {
    url: 'https://testflight.apple.com/join/abc123',
    installVerified: true,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  for (const rehearsal of [true, 'false', 0]) {
    manifest({ ...release, testFlight, rehearsal });
    await closed();
  }
  manifest({ ...release, testFlight, rehearsal: false });
  expect((await get(apk)).status).toBe(200);
  expect(await (await get()).json()).toMatchObject({ testFlight: { url: testFlight.url } });
});
