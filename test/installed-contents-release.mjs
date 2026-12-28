import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkApplicationContents } from '../scripts/ios-release.mjs';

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
