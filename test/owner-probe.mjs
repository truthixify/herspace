import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
export async function probe(signed, pdf) {
  assert.notEqual(process.getuid(), 0);
  assert.equal(existsSync('node_modules/@workos-inc'), false);
  assert.equal(existsSync('src'), false);
  console.log(process.platform, process.arch, process.version, 'uid', process.getuid());
  const exec = (arg) => {
    const r = spawnSync(process.execPath, ['owner.js', arg], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    return JSON.parse(r.stdout);
  };
  assert.equal(exec('--provision').empty, true);
  const wake = spawnSync(
    '/usr/bin/env',
    ['/usr/local/bin/node', '/opt/herspace/owner.js', '--scheduled'],
    { encoding: 'utf8' },
  );
  assert.equal(wake.status, 0);
  assert.equal(wake.stdout, '');
  console.log('Unconfigured owner wake exited cleanly before service startup.');
  for (const i of [0, 1]) {
    const child = spawn(process.execPath, ['owner.js']);
    const [out] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    assert.equal(out.toString().trim(), 'Personal service ready.');
    const check = exec('--check-service');
    assert.equal(check.ready, true);
    assert.equal(check.empty, true);
    const base = 'http://127.0.0.1:8080';
    assert.deepEqual(await (await fetch(base + '/api/health')).json(), { ok: true, mode: 'live' });
    const route = base + '/api/state';
    assert.equal((await fetch(route)).status, 401);
    const reply = await fetch(route, { headers: { 'x-herspace-delegation': signed } });
    assert.equal(reply.status, i === 0 ? 200 : 401);
    if (!i) {
      const state = await reply.json();
      assert.equal(state.setup, null);
      assert.equal(state.demo, false);
      assert.deepEqual(state.reminderSchedule.items, []);
    } else {
      const response = await fetch(base + '/api/vault/visit-brief', {
        method: 'POST',
        body: Buffer.from(pdf.preview.body, 'base64'),
        headers: pdf.preview.headers,
      });
      assert.equal(response.status, 200);
      const image = await response.json();
      assert.equal(image.preview, true);
      assert.equal(Buffer.from(image.page, 'base64').readUInt32BE(20), 1684);
      assert.ok(image.markdown.includes('µg/mL'));
      console.log('Network-isolated owner rendered a private PDF preview in memory.');
      const upload = await fetch(base + '/api/vault/local', {
        method: 'POST',
        body: Buffer.from(pdf.body, 'base64'),
        headers: pdf.headers,
      });
      assert.equal(upload.status, 200);
      const { record } = await upload.json();
      assert.equal(record.original.bytes, pdf.size);
      assert.equal(record.original.reportedDate, '2026-01-01');
      assert.equal(record.boxSource, null);
      console.log(
        'Network-isolated owner read a searchable PDF and retained the original, bytes',
        pdf.size,
      );
    }
    const stopped = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await stopped, [0, null]);
    console.log(
      'Linux service ready, schema',
      check.schema,
      'anonymous reads refused, signed request',
      reply.status,
      'shut down cleanly',
    );
  }
}
