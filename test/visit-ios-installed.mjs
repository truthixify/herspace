import '../src/demo/enable.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalAccess } from '../src/access/service.ts';
import { appleBriefSimulator, readApprovedCopy } from './installed-brief-harness.mjs';

test('Apple Files cancels and then exports the reviewed PDF to a dedicated simulator folder', async (t) => {
  const { id, simctl, exercise } = appleBriefSimulator();
  const groups = simctl('get_app_container', id, 'com.apple.DocumentsApp', 'groups');
  const group = groups
    .split('\n')
    .find((line) => line.startsWith('group.com.apple.FileProvider.LocalStorage\t'))
    ?.split('\t')[1];
  assert.ok(group?.includes('/' + id + '/data/Containers/Shared/AppGroup/'));
  const directory = mkdtempSync(join(tmpdir(), 'herspace-apple-brief-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = mkdtempSync(join(group, 'File Provider Storage', 'HerSpace local copy check '));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const app = createLocalAccess({ directory });
  try {
    app.server.listen(8096, '127.0.0.1');
    await once(app.server, 'listening');
    await exercise('testExportReviewedBriefToLocalFiles');
  } finally {
    await app.close();
  }
  const { fileDigest } = readApprovedCopy(directory, 'ios');
  const actual = createHash('sha256')
    .update(readFileSync(join(folder, 'HerSpace.pdf')))
    .digest('hex');
  assert.ok(fileDigest === actual, 'Local copy differs from the reviewed page.');
  t.diagnostic(
    'Verified the local Files export after sign-out against the original reviewed one-page PDF.',
  );
});
