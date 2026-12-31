import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkUpload, digest, verifyMessagingResources } from '../scripts/mobile-release.mjs';
import { closedSimulator, fingerprint } from '../scripts/check-ios-startup.mjs';
import { checkCandidate, continuity, publicFiles, testFlight } from '../scripts/package-mobile.mjs';
import { readDownloads } from '../src/server/downloads.ts';

const body = Buffer.from('isolated transport test');
test('launch measurements refuse configured copies and distinguish installed files even under the same version', (t) => {
  const info = { DTPlatformName: 'iphonesimulator', CFBundleIdentifier: 'xyz.herspace.app' };
  const device = { origin: '', linkOrigin: '', approved: '' };
  const config = { appId: info.CFBundleIdentifier, plugins: { HerSpaceDevice: device } };
  closedSimulator(info, config);
  for (const property of ['origin', 'linkOrigin', 'approved']) {
    assert.throws(
      () =>
        closedSimulator(info, {
          ...config,
          plugins: { HerSpaceDevice: { ...device, [property]: 'https://access.invalid' } },
        }),
      /unconfigured/,
    );
  }
  assert.throws(
    () => closedSimulator({ ...info, DTPlatformName: 'iphoneos' }, config),
    /unconfigured/,
  );
  assert.throws(
    () => closedSimulator(info, { ...config, server: { url: 'https://access.invalid' } }),
    /unconfigured/,
  );
  assert.throws(
    () => closedSimulator(info, { ...config, appId: 'xyz.herspace.app.development' }),
    /unconfigured/,
  );
  const dir = mkdtempSync(join(tmpdir(), 'ios-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'Info.plist'), JSON.stringify(info));
  writeFileSync(join(dir, 'app.js'), body);
  writeFileSync(join(dir, 'App'), 'native');
  const built = fingerprint(dir);
  assert.equal(fingerprint(dir), built);
  writeFileSync(join(dir, 'app.js'), 'prior');
  assert.notEqual(fingerprint(dir), built);
  writeFileSync(join(dir, 'app.js'), body);
  writeFileSync(join(dir, 'App'), 'other');
  assert.notEqual(fingerprint(dir), built);
  writeFileSync(join(dir, 'App'), 'native');
  assert.equal(fingerprint(dir), built);
  writeFileSync(join(dir, 'helper.xctest'), body);
  assert.throws(() => fingerprint(dir), /test code/);
});
const identity = {
  appId: 'xyz.herspace.app',
  version: '1.2.3',
  build: 41,
  revision: 'a'.repeat(40),
  webSha256: digest('web'),
};
const android = {
  sha256: digest(body),
  bytes: body.length,
  signerSha256: digest('local certificate'),
  minSdk: 26,
  signatureVerified: true,
  installVerified: true,
};
const ios = {
  team: 'ABC1234567',
  sha256: digest('archive'),
  signerSha256: digest('certificate'),
  signatureVerified: true,
};
const origin = 'https://access.invalid';
const linkOrigin = 'https://links.invalid';
const release = {
  ...identity,
  android,
  ios,
  origin,
  linkOrigin,
  rehearsal: false,
  schemaVersion: 2,
  bundleSha256: digest('bundle'),
  play: { sha256: digest('store') },
};

function receipt(now) {
  return {
    ...identity,
    url: 'https://testflight.apple.com/join/Ab3',
    verifiedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 86400000).toISOString(),
    ipaSha256: ios.sha256,
    installVerified: true,
  };
}

test('the signed Android bundle must match the package, SDKs and exact verified return host', () => {
  const entry = {
    packageName: identity.appId,
    versionName: identity.version,
    versionCode: String(identity.build),
    launcher: true,
    delivery: true,
    privateDefaults: true,
    minimum: '26',
    target: '37',
    debuggable: '',
    links: ['links.invalid'],
  };
  checkUpload(entry, identity, linkOrigin);
  for (const update of [
    { packageName: identity.appId + '.debug' },
    { versionName: '1.2.2' },
    { versionCode: '40' },
    { minimum: '25' },
    { target: '36' },
    { launcher: false },
    { delivery: false },
    { privateDefaults: false },
    { debuggable: 'true' },
    { links: [] },
    { links: ['other.invalid'] },
    { links: ['links.invalid', 'other.invalid'] },
  ])
    assert.throws(
      () => checkUpload({ ...entry, ...update }, identity, linkOrigin),
      /signed Android bundle/,
    );
});

test('a release cannot move backwards, replace signed bytes in a build, or silently change signer or web revision', () => {
  const ticket = { ...identity, directory: 'android-ABC123' };
  checkCandidate('android', ticket, identity);
  for (const update of [
    { directory: 'android-../abc' },
    { webSha256: digest('new') },
    { revision: 'b'.repeat(40) },
  ])
    assert.throws(() => checkCandidate('android', { ...ticket, ...update }, identity));
  continuity(release, release);
  continuity(release, { ...release, build: 42, ios: { ...ios, signerSha256: digest('renewed') } });
  for (const changes of [
    { build: 40 },
    { android: undefined },
    { ios: undefined },
    { appId: 'other' },
    { build: 42, android: { ...android, signerSha256: digest('new') } },
    { build: 42, ios: { ...ios, team: 'QRS1234567' } },
    { webSha256: digest('another web bundle') },
    { android: { ...android, sha256: digest('changed') } },
    { bundleSha256: digest('config') },
    { ios: { ...ios, sha256: digest('new ipa') } },
  ])
    assert.throws(() => continuity(release, { ...release, ...changes }));
});

test('an invitation must refer to a tested IPA on this build and expire within its review window', () => {
  const now = Date.now();
  const submitted = receipt(now);
  assert.equal(testFlight(submitted, release, now).ipaSha256, ios.sha256);
  for (const changes of [
    { appId: 'other' },
    { version: '1.2.4' },
    { build: 40 },
    { installVerified: false },
    { url: 'https://testflight.apple.com.invalid/join/Ab3' },
    { url: submitted.url + '?token=test' },
    { verifiedAt: new Date(now + 1000).toISOString() },
    { verifiedAt: undefined },
    { expiresAt: new Date(now).toISOString() },
    { expiresAt: new Date(now + 90 * 86400000).toISOString() },
    { ipaSha256: digest('other') },
  ])
    assert.throws(() => testFlight({ ...submitted, ...changes }, release, now), /TestFlight/);
  assert.throws(() => testFlight(submitted, { ...identity }, now));
});

test('only approved files are copied, with each channel separately bound to the verified release', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herspace-channel-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const invite = testFlight(receipt(Date.now()), release);
  const publication = {
    ...release,
    privateField: 'private',
    testFlight: { ...invite, note: 'private' },
    android: { ...android, path: 'private' },
    ios: { ...ios, profile: 'private' },
  };
  writeFileSync(join(dir, 'herspace.apk'), body);
  for (const name of ['herspace.aab', 'herspace.ipa', 'ExportOptions.plist'])
    writeFileSync(join(dir, name), 'private');
  const manifestSha256 = await publicFiles(dir, publication);
  const folder = join(dir, 'public');
  assert.deepEqual(readdirSync(folder).sort(), ['herspace.apk', 'manifest.json']);
  const file = join(folder, 'manifest.json');
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private|play|profile/);
  const record = JSON.parse(text);
  const policy = {
    manifestSha256,
    webSha256: identity.webSha256,
    origin,
    linkOrigin,
    appleTeam: ios.team,
    androidCertificates: [android.signerSha256],
  };
  const info = async (changes = {}) =>
    (await readDownloads(folder, { ...policy, ...changes })).publicInfo;
  const valid = await info();
  assert.equal(valid.android.sha256, android.sha256);
  assert.equal(valid.testFlight.url, invite.url);
  for (const changes of [
    { manifestSha256: undefined },
    { manifestSha256: digest('different') },
    { webSha256: digest('wrong') },
    { linkOrigin: origin },
    { origin: 'https://other.invalid' },
    { linkOrigin: undefined },
  ])
    assert.deepEqual(await info(changes), { android: null, testFlight: null });
  assert.deepEqual(await info({ appleTeam: undefined }), { ...valid, testFlight: null });
  assert.deepEqual(await info({ androidCertificates: [digest('bad')] }), {
    ...valid,
    android: null,
  });
  for (const changes of [
    { ipaSha256: digest('other') },
    { verifiedAt: new Date(Date.now() + 60000).toISOString() },
    { expiresAt: new Date(Date.now() - 60_000).toISOString() },
  ]) {
    const changed = JSON.stringify({ ...record, testFlight: { ...record.testFlight, ...changes } });
    writeFileSync(file, changed);
    assert.deepEqual(await info({ manifestSha256: digest(changed) }), {
      ...valid,
      testFlight: null,
    });
  }
  writeFileSync(file, text + ' ');
  assert.deepEqual(await info(), { android: null, testFlight: null });
  writeFileSync(file, text);
  writeFileSync(join(folder, 'herspace.apk'), Buffer.alloc(body.length));
  assert.deepEqual(await info(), { ...valid, android: null });
});

test('an IPA without a verified channel stays outside the public manifest', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herspace-hidden-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  await publicFiles(dir, { ...release, android: undefined });
  assert.deepEqual(readdirSync(join(dir, 'public')), ['manifest.json']);
  const info = JSON.parse(readFileSync(join(dir, 'public', 'manifest.json'), 'utf8'));
  assert.equal(info.ios, undefined);
  assert.equal(info.play, undefined);
  assert.equal(info.testFlight, undefined);
});

test('the signed resources must belong to the selected Android project and package', () => {
  const client = {
    client_info: {
      android_client_info: { package_name: identity.appId },
      mobilesdk_app_id: 'test-app',
    },
    api_key: [{ current_key: 'test-client' }],
  };
  const config = {
    project_info: { project_number: '12345', project_id: 'test-project' },
    client: [client],
  };
  const resources = Object.entries({
    google_api_key: 'test-client',
    google_app_id: 'test-app',
    gcm_defaultSenderId: '12345',
    project_id: 'test-project',
  })
    .map(([id, v]) => '    resource 0x7f0e001c string/' + id + '\n      () "' + v + '"')
    .join('\n');
  verifyMessagingResources(resources, config);
  for (const input of [
    resources + '\n' + resources,
    resources.replace('12345', '54321'),
    resources.replace('test-app', 'another'),
    resources.replace('test-project', 'other'),
    resources.replace('test-client', 'other'),
  ])
    assert.throws(() => verifyMessagingResources(input, config), /registration/);
  for (const altered of [{ client: [client, client] }, { type: 'service_account' }, { client: [] }])
    assert.throws(() => verifyMessagingResources(resources, { ...config, ...altered }), /approved/);
});
