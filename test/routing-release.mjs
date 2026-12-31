import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { privateServices } from './route-harness.mjs';
import { serviceOrigin } from '../src/provisioning/destination.ts';
import { routingSettings } from '../src/managed/settings.ts';

test('two compiled private processes isolate histories, profiles and sharing when changing clients or restarting', async (t) => {
  const { account, config, effects, db, perform } = await privateServices(t);
  const a = await account(),
    b = await account();
  assert.notEqual(a.row.sprite, b.row.sprite);
  const shared = randomUUID();
  const records = [];
  for (const owner of [a, b]) {
    const message = randomUUID();
    const initial = await owner.web.send('state');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.setup, null);
    assert.equal(initial.body.demo, false);
    assert.deepEqual((await owner.web.send('history')).body.items, []);
    assert.deepEqual(initial.body.conversations, []);
    assert.deepEqual(initial.body.records, []);
    const setup = await owner.web.captured(
      'profile/setup',
      { displayName: shared },
      randomUUID(),
      'PUT',
    );
    assert.equal(setup.status, 200);
    const log = await owner.web.captured('logs', { free_text: message });
    assert.equal(log.status, 200);
    records.push(message);
  }
  const voice = (await a.web.send('consents')).body.consents.find((v) => v.purpose === 'voice');
  assert.equal(
    (
      await a.web.send('consents/voice', {
        method: 'PUT',
        body: { granted: false, version: voice.version },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await b.web.send('consents/voice', {
        method: 'PUT',
        body: { granted: true, version: voice.version },
      })
    ).status,
    403,
  );
  const destination = (owner) => {
    const db = new DatabaseSync(owner.service.env.HERSPACE_DB_PATH, { readOnly: true });
    try {
      return db.prepare("SELECT destination FROM consent_events WHERE purpose='voice'").get()
        ?.destination;
    } finally {
      db.close();
    }
  };
  const original = destination(a);
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(destination(b), undefined);
  await a.service.stop();
  await a.service.start();
  for (const [index, owner] of [a, b].entries()) {
    for (const client of [owner.web, owner.client('ios'), owner.client('android')]) {
      const state = await client.send('state');
      assert.equal(state.status, 200);
      assert.equal(state.body.profile.display_name, shared);
      assert.ok(state.body.consents.every((v) => !v.granted && !v.enabled));
      const decision = state.body.consents.find((v) => v.purpose === 'voice');
      assert.equal(Boolean(decision.withdrawnAt), index === 0);
      assert.equal(decision.permission, index === 0 ? 'declined' : 'undecided');
      assert.equal(decision.availability, 'unavailable');
      assert.equal(decision.latestJob, null);
      assert.equal('destination' in decision, false);
      assert.equal(destination(owner) === original, index === 0);
      assert.ok(!state.raw.includes(Buffer.from(records[1 - index])));
      const history = await client.send('history');
      assert.equal(history.status, 200);
      assert.ok(history.raw.includes(Buffer.from(records[index])));
      assert.ok(!history.raw.includes(Buffer.from(records[1 - index])));
      for (const value of [
        owner.row.owner,
        owner.row.sprite,
        owner.row.url,
        client.token,
        client.identity,
      ])
        assert.ok(!state.raw.includes(Buffer.from(value)));
    }
  }
  assert.equal(
    (
      await b.web.send('consents/voice', {
        method: 'PUT',
        body: { granted: false, version: voice.version },
      })
    ).status,
    200,
  );
  assert.match(destination(b), /^[a-f0-9]{64}$/);
  assert.notEqual(destination(a), destination(b));
  assert.equal((await perform('/api/state')).status, 401);
  const before = effects.paths.length;
  assert.equal(
    (await a.web.send('state', { headers: { 'x-herspace-scope': b.row.environment } })).status,
    403,
  );
  assert.equal(
    (await a.web.send('state', { headers: { 'x-herspace-device': b.web.id } })).status,
    403,
  );
  assert.equal((await a.web.send('state?environment=' + b.row.environment)).status, 400);
  assert.equal(
    (await a.web.send('state', { headers: { 'x-herspace-delegation': 'unsigned' } })).status,
    400,
  );
  assert.equal((await a.web.send('cron/tick', { body: {} })).status, 404);
  assert.equal(effects.paths.length, before);
  assert.throws(
    () =>
      db
        .prepare('UPDATE allocations SET url=? WHERE job=?')
        .run('https://other.sprites.app', a.row.job),
    /Cannot redirect/,
  );
  for (const suffix of ['', '-wal', '-shm']) {
    const file = config.HERSPACE_ACCESS_DB_PATH + suffix;
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    for (const value of [...records, shared, a.web.token, b.web.token])
      assert.ok(!bytes.includes(Buffer.from(value)));
  }
});
test('authorization fails before transfer on reversed placement, provider refusal, stale session, quota hold or bad private URL', async (t) => {
  const { account, perform, settings, targets, effects, trusted, db } = await privateServices(t);
  const a = await account(),
    b = await account();
  for (const url of [
    'https://some.invalid',
    'https://one.sprites.app.other.invalid',
    'https://u@one.sprites.app',
    'https://one.sprites.app/a',
    'http://a.sprites.app',
  ])
    assert.equal(serviceOrigin(url), null);
  assert.throws(() => routingSettings({ ...settings, HERSPACE_SCHEDULER_PUBLIC_KEY: undefined }));
  assert.throws(() => routingSettings({ ...settings, HERSPACE_AUTHORITY_PRIVATE_KEY: 'invalid' }));
  targets.set(a.row.url, b.service);
  const mismatch = await a.web.captured('logs', { free_text: randomUUID() });
  assert.equal(mismatch.status, 503);
  assert.deepEqual(effects.paths, ['/internal/binding']);
  targets.set(a.row.url, a.service);
  effects.blocked = true;
  assert.equal((await a.web.send('state')).status, 503);
  effects.blocked = false;
  effects.intercept = (res, url) =>
    url.pathname === '/api/state'
      ? new Response('{}', { headers: { 'content-type': 'application/json' } })
      : res;
  assert.equal((await a.web.send('state')).status, 503);
  effects.intercept = undefined;
  const count = effects.paths.length;
  const phone = a.client('ios');
  assert.equal(
    (await perform('/api/state', { headers: phone.headers, client: 'android' })).status,
    401,
  );
  trusted.delete(phone.identity);
  assert.equal((await phone.send('state')).status, 401);
  db.prepare("UPDATE allocations SET status='suspended' WHERE job=?").run(a.row.job);
  assert.equal((await a.web.send('state')).status, 503);
  assert.equal(effects.paths.length, count);
  assert.equal((await b.web.send('state')).status, 200);
});
async function exportFor(s, owner, format = 'json') {
  const { operation, headers } = await s.elevated(owner, owner.web, 'export', randomUUID(), {
    type: 'export',
    format,
  });
  const options = { headers, body: { operationId: operation, format } };
  const start = await owner.web.send('exports', options);
  assert.equal(start.status, 200);
  assert.equal(start.body.status, 'ready');
  assert.equal((await owner.web.send('exports', options)).status, 403);
  return 'exports/' + start.body.id + '/download';
}
test('owner exports require fresh authorization and are device-specific and single use', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    b = await s.account();
  const operationId = randomUUID();
  assert.equal(
    (
      await a.web.send('exports', {
        headers: { 'idempotency-key': operationId },
        body: { operationId },
      })
    ).status,
    403,
  );
  const note = randomUUID();
  assert.equal((await a.web.captured('logs', { free_text: note })).status, 200);
  for (const format of ['json', 'text']) {
    const path = await exportFor(s, a, format);
    assert.equal((await b.web.send(path)).status, 404);
    assert.equal((await a.client('ios').send(path)).status, 404);
    const download = await a.web.send(path);
    assert.equal(download.status, 200);
    assert.match(download.headers['content-disposition'], /^attachment;/);
    assert.match(download.headers['cache-control'], /no-store/);
    assert.ok(download.raw.includes(Buffer.from(note)));
    assert.equal((await a.web.send(path)).status, 410);
  }
});

test('withdrawing a binding stops both a pending download and an open stream', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const path = await exportFor(s, a);
  const stream = await s.open(a.web, 'events?schedule=1');
  assert.equal(stream.statusCode, 200);
  const connected = await once(stream, 'data', { signal: AbortSignal.timeout(3000) });
  assert.match(connected[0].toString(), /^: connected/);
  const closed = new Promise((resolve) => stream.once('close', resolve));
  const pending = Promise.withResolvers(),
    cancelled = Promise.withResolvers();
  const forwarded = [];
  s.effects.intercept = (res, url, options) => {
    if (!url.pathname.endsWith('/download')) return res;
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    return new Response(
      new ReadableStream({
        async start(controller) {
          const chunk = await reader.read();
          assert.ok(chunk.value.length > 0);
          pending.resolve();
          const stop = () => {
            controller.error(new Error('cancelled'));
            cancelled.resolve();
            void reader.cancel().catch(() => {});
          };
          if (options.signal.aborted) stop();
          else options.signal.addEventListener('abort', stop, { once: true });
        },
        cancel() {
          return reader.cancel().catch(() => {});
        },
      }),
      { headers: res.headers },
    );
  };
  const transfer = s.open(a.web, path);
  await pending.promise;
  s.db.prepare("UPDATE allocations SET status='closing' WHERE job=?").run(a.row.job);
  const res = await transfer;
  assert.equal(res.statusCode, 503);
  for await (const chunk of res) forwarded.push(chunk);
  await Promise.all([closed, cancelled.promise]);
  const refusal = JSON.parse(Buffer.concat(forwarded));
  assert.equal(refusal.code, 'temporarily_unavailable');
  assert.equal('profile' in refusal, false);
  assert.equal(res.headers['content-disposition'], undefined);
  assert.equal(stream.complete, false);
  assert.equal((await a.web.send('state')).status, 503);
});

test('access requires the assigned application digest before forwarding an entry and rejects unannounced updates', async (t) => {
  const s = await privateServices(t);
  const first = await s.account();
  const other = await s.account();
  const digest = 'd'.repeat(64);
  const pin = first.row.environment + '@sha256:' + digest;
  assert.throws(() => routingSettings({ ...s.settings, HERSPACE_OWNER_UPDATE: pin + '/moved' }));
  const settings = routingSettings({ ...s.settings, HERSPACE_OWNER_UPDATE: pin });
  assert.equal(settings.update, pin);
  s.config.routes.update = settings.update;
  const wrong = first.service.run(['--protect-store'], { HERSPACE_OWNER_UPDATE: pin });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /pinned personal application/);
  assert.equal((await other.web.send('state')).status, 200);
  const change = async () => first.web.captured('logs', { mood: 'calm' });
  const refused = async () => {
    s.effects.paths.length = 0;
    assert.equal((await change()).status, 503);
    assert.deepEqual(s.effects.paths, ['/internal/binding']);
  };
  await refused();
  let update = 'e'.repeat(64);
  s.effects.intercept = async (response, url) => {
    if (url.pathname !== '/internal/binding') return response;
    const bytes = JSON.stringify({ ...(await response.json()), update });
    const headers = new Headers(response.headers);
    headers.set('content-length', String(Buffer.byteLength(bytes)));
    return new Response(bytes, { status: response.status, headers });
  };
  await refused();
  update = digest;
  assert.equal((await change()).status, 200);
  delete s.config.routes.update;
  await refused();
  s.effects.intercept = undefined;
  assert.equal((await first.web.send('state')).status, 200);
});
