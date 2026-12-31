import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkApplicationContents, validateSignInReturn } from '../scripts/ios-release.mjs';

test('a signed iPhone installation needs its actual return domain or an explicitly restricted local session', () => {
  const device = {
    origin: 'https://access.herspace.invalid',
    linkOrigin: 'https://links.herspace.invalid',
  };
  const local = { 'get-task-allow': true };
  const signed = {
    'get-task-allow': false,
    'com.apple.developer.associated-domains': [
      'applinks:links.herspace.invalid',
      'webcredentials:links.herspace.invalid',
    ],
  };
  assert.doesNotThrow(() => validateSignInReturn({}, {}, false));
  assert.doesNotThrow(() => validateSignInReturn(device, signed, false));
  for (const domain of signed['com.apple.developer.associated-domains']) {
    assert.throws(
      () =>
        validateSignInReturn(device, { 'com.apple.developer.associated-domains': [domain] }, false),
      /verified return domain/,
    );
  }
  assert.throws(() => validateSignInReturn(device, local, false), /verified return domain/);
  assert.throws(
    () => validateSignInReturn({ ...device, linkOrigin: 'https://other.invalid' }, signed, false),
    /verified return domain/,
  );
  assert.throws(() => validateSignInReturn({ origin: device.origin }, signed, false), /distinct/);
  assert.throws(() => validateSignInReturn(device, signed, true), /cannot be distributed/);
  assert.throws(() => validateSignInReturn(device, local, false, true), /missing from this build/);
  assert.throws(() => validateSignInReturn(device, signed, true, true), /local signing/);
  assert.doesNotThrow(() => validateSignInReturn(device, local, true, true));
});

test('the personal package check rejects test targets and XCTest libraries after an incremental rebuild', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'installed-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [
    'PlugIns/HerSpaceDeviceTests.xctest',
    'Frameworks/XCTest.framework',
    'Frameworks/XCTestCore.framework',
  ]) {
    const app = mkdtempSync(join(root, 'app-'));
    mkdirSync(join(app, 'Frameworks', 'Capacitor.framework'), { recursive: true });
    assert.doesNotThrow(() => checkApplicationContents(app));
    mkdirSync(join(app, path), { recursive: true });
    assert.throws(() => checkApplicationContents(app), /test code/);
  }
});
