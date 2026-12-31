import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
export async function probe(signed, pdf) {
  assert.notEqual(process.getuid(), 0);
  assert.equal(existsSync('node_modules/@workos-inc'), false);
  assert.equal(existsSync('src'), false);
  console.log(process.platform, process.arch, process.version, 'uid', process.getuid());
  const update = process.env.HERSPACE_OWNER_UPDATE;
  const program = update ? '/opt/herspace/owner-' + pdf.build + '.js' : '/opt/herspace/owner.js';
  const exec = (arg) => {
    const r = spawnSync(process.execPath, [program, arg], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    return JSON.parse(r.stdout);
  };
  const initial = exec('--provision');
  assert.equal(initial.empty, true);
  assert.equal(initial.update, update ? pdf.build : undefined);
  const wake = spawnSync('/usr/bin/env', ['/usr/local/bin/node', program, '--scheduled'], {
    encoding: 'utf8',
  });
  assert.equal(wake.status, 0);
  assert.equal(wake.stdout, '');
  console.log('Unconfigured owner wake exited cleanly before service startup.');
  for (const i of [0, 1]) {
    const child = spawn(process.execPath, [program]);
    const [out] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    assert.equal(out.toString().trim(), 'Personal service ready.');
    const check = exec('--check-service');
    assert.equal(check.ready, true);
    assert.equal(check.empty, true);
    assert.equal(check.update, update ? pdf.build : undefined);
    const base = 'http://127.0.0.1:8080';
    assert.deepEqual(await (await fetch(base + '/api/health')).json(), { ok: true, mode: 'live' });
    if (!i) {
      const verified = await fetch(base + '/internal/binding', {
        headers: { 'x-herspace-delegation': pdf.binding },
      });
      assert.equal(verified.status, 200);
      const binding = await verified.json();
      assert.equal(binding.environment, process.env.HERSPACE_ENVIRONMENT_ID);
      assert.equal(binding.schema, check.schema);
      assert.equal(binding.update, update ? pdf.build : undefined);
      if (update) console.log('Confirmed the exact application digest on the private route.');
    }
    const observation = base + '/internal/qualification';
    const response = await fetch(observation, pdf.check[i]);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.storage.volume, true);
    assert.equal(report.storage.independent, true);
    assert.equal(report.build, pdf.build);
    assert.equal(report.window.differentProcess, i === 1);
    assert.equal(report.window.sameBuild, true);
    assert.equal(report.window.journey.initiallyEmpty, true);
    assert.equal(report.window.journey.noOptionalExchanges, true);
    assert.deepEqual(report.window.journey.turns, []);
    assert.deepEqual(report.window.journey.documents, []);
    assert.equal(report.window.journey.entry, null);
    assert.equal(report.grants.length, 7);
    assert.equal(
      report.grants.some((v) => v.enabled),
      false,
    );
    assert.equal((await fetch(observation, pdf.check[i])).status, 401);
    if (i) {
      const cleared = await fetch(observation, pdf.check[2]);
      assert.equal(cleared.status, 200);
      assert.equal((await cleared.json()).window, null);
      console.log('Confirmed the original opaque marker across process restart and cleared it.');
    }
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
