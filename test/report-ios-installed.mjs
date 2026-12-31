import '../src/demo/enable.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalAccess } from '../src/access/service.ts';
import { appleBriefSimulator } from './installed-brief-harness.mjs';
import { privateReport } from './installed-report-harness.mjs';

test('Apple Files retries a private report and sends only the selected result to a one-page brief', async (t) => {
  const { id, simctl, exercise } = appleBriefSimulator();
  const groups = simctl('get_app_container', id, 'com.apple.DocumentsApp', 'groups');
  const group = groups
    .split('\n')
    .find((line) => line.startsWith('group.com.apple.FileProvider.LocalStorage\t'))
    ?.split('\t')[1];
  assert.ok(group?.includes('/' + id + '/data/Containers/Shared/AppGroup/'));
  const directory = mkdtempSync(join(tmpdir(), 'herspace-apple-report-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = mkdtempSync(join(group, 'File Provider Storage', 'HerSpace report check '));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const report = 'Report.pdf';
  const { original, observe, verify } = await privateReport(directory, report);
  writeFileSync(join(folder, report), original, { mode: 0o600, flag: 'wx' });
  const app = createLocalAccess({ directory });
  app.server.on('request', (req) => observe(req.method, req.url));
  try {
    app.server.listen(8096, '127.0.0.1');
    await once(app.server, 'listening');
    await exercise('testPickAndReopenPrivateReport');
  } finally {
    await app.close();
  }
  verify();
});
