import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices, verifiedClient } from './route-harness.mjs';

async function service(t) {
  const s = await privateServices(t);
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
    if (id === s.fields.session) s.fields.active = false;
  };
  const a = await s.account();
  const b = await s.account();
  const apple = a.client('ios');
  const android = a.client('android');
  const setup = await a.web.captured(
    'profile/setup',
    { displayName: randomUUID() },
    randomUUID(),
    'PUT',
  );
  assert.equal(setup.status, 200);
  const saved = await apple.captured('logs', { free_text: randomUUID() });
  assert.equal(saved.status, 200);
  const id = saved.body.log.id;
  const revision = saved.body.receipt.revision;
  const path = 'history/log/' + id;
  const remove = (proof, cleanup = false, change = {}) =>
    a.web.send(path, {
      method: 'DELETE',
      body: { confirm: true, cleanup },
      headers: { 'if-match': '"' + revision + '"', ...proof, ...change },
    });
  const verify = (client, purpose, details, key = randomUUID()) =>
    s.elevated(a, client, purpose, key, details);
  const status = async (user, reference, client = 'web', retry = false) => {
    const { headers } = await verifiedClient(
      s,
      client,
      retry ? 'retry' : 'receipt',
      user,
      reference,
    );
    return await s.perform('/api/removals/' + reference + (retry ? '/retry' : ''), {
      client,
      headers,
      ...(retry ? { body: { confirm: true } } : {}),
    });
  };
  const db = () => new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  return { s, a, b, apple, android, id, revision, path, remove, verify, status, db };
}
test('fresh proof requires the same format, cleanup, revision, owner and initiating device', async (t) => {
  const { s, a, b, apple, id, revision, path, remove, verify, status } = await service(t);
  const ticket = await verify(a.web, 'export', { type: 'export', format: 'text' });
  const exportData = (format, device = a.web) =>
    device.send('exports', {
      body: { operationId: ticket.operation, format },
      headers: ticket.headers,
    });
  assert.equal((await exportData('json')).status, 403);
  assert.equal((await exportData('text', apple)).status, 403);
  assert.equal((await exportData('text', b.web)).status, 403);
  assert.equal((await remove(ticket.headers)).status, 403);
  assert.equal((await remove()).status, 403);
  assert.equal((await exportData('text')).status, 200);
  const choice = { type: 'entry', id, revision, cleanup: false };
  const proof = await verify(a.web, 'remove', choice);
  assert.equal((await remove(proof.headers, true)).status, 403);
  assert.equal((await remove(proof.headers, false, { 'if-match': '"2"' })).status, 403);
  assert.equal(
    (
      await a.web.send('removals', {
        body: { operationId: proof.operation, confirm: true, destination: 'memory' },
        headers: proof.headers,
      })
    ).status,
    403,
  );
  s.db.prepare('UPDATE identity_attempts SET expires=0 WHERE operation=?').run(proof.operation);
  assert.equal((await remove(proof.headers)).status, 403);
  assert.equal((await apple.send(path)).status, 200);
  const fresh = await verify(a.web, 'remove', choice);
  const result = await remove(fresh.headers);
  assert.equal(result.status, 200);
  assert.equal(result.body.removed, true);
  const receipt = result.body.removal;
  assert.equal(receipt.active, 'removed');
  assert.equal((await apple.send(path)).status, 404);
  assert.equal((await remove(fresh.headers)).status, 403);
  const again = await verify(a.web, 'remove', choice, fresh.operation);
  assert.deepEqual((await remove(again.headers)).body.removal, receipt);
  assert.equal((await status(b.user, receipt.id)).status, 404);
  assert.deepEqual((await status(a.user, fresh.operation, 'ios')).body, receipt);
  const read = await verify(apple, 'receipt', undefined, receipt.id);
  assert.equal(
    (
      await apple.send('removals/' + receipt.id + '/retry', {
        headers: read.headers,
        body: { confirm: true },
      })
    ).status,
    403,
  );
  assert.equal((await apple.send('removals/' + receipt.id, { headers: read.headers })).status, 200);
  assert.equal((await apple.send('removals/' + receipt.id, { headers: read.headers })).status, 403);
});
test('cleanup and endpoint changes require different proofs and leave accepted records intact', async (t) => {
  const { a, verify, apple, android, path, status } = await service(t);
  const memory = await verify(android, 'remove', { type: 'memory' });
  const body = { operationId: memory.operation, destination: 'memory', confirm: true };
  const omit = await android.send('removals', { body });
  assert.equal(omit.status, 403);
  const approved = await android.send('removals', { body, headers: memory.headers });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.memory, 'not-shared');
  assert.equal(approved.body.active, 'retained');
  assert.equal((await status(a.user, approved.body.id, 'android', true)).body.active, 'retained');
  const target = 'https://approved.invalid';
  const session = await verify(apple, 'endpoint', { type: 'endpoint', target });
  const switchTo = (address) =>
    apple.send('session/logout', {
      body: { changeEndpoint: true, target: address },
      headers: session.headers,
    });
  assert.equal((await switchTo('https://different.invalid')).status, 403);
  assert.equal((await apple.send(path)).status, 200);
  assert.equal((await switchTo(target)).status, 200);
  assert.equal((await apple.send('session')).body.authenticated, false);
  assert.equal((await android.send(path)).status, 200);
});
test('a verified closure seals the runtime across restart and leaves only scoped status for the former owner', async (t) => {
  const { s, a, b, verify, apple, android, status, db } = await service(t);
  const close = await verify(apple, 'closure', { type: 'closure', cleanup: false });
  const submit = (cleanup) =>
    apple.send('account/closure', {
      body: { operationId: close.operation, cleanup, confirm: true },
      headers: close.headers,
    });
  assert.equal((await submit(true)).status, 403);
  assert.equal((await android.send('state')).status, 200);
  const stream = await s.open(a.web, 'events');
  stream.resume();
  const ended = new Promise((resolve) => stream.once('close', resolve));
  const result = await submit(false);
  assert.equal(result.status, 200);
  assert.equal(result.body.active, 'removed');
  assert.equal(result.body.id, close.operation);
  await ended;
  for (const device of [a.web, apple, android])
    assert.equal((await device.send('state')).status, 401);
  assert.equal((await b.web.send('state')).status, 200);
  assert.equal((await status(b.user, close.operation)).status, 404);
  assert.deepEqual((await status(a.user, close.operation)).body, result.body);
  assert.ok(!JSON.stringify(result.body).includes(a.user));
  assert.equal(s.ledger.lookup(s.attempts.subject(a.user)).status, 'closing');
  const contents = db();
  try {
    for (const table of [
      'daily_logs',
      'entry_sources',
      'conversations',
      'provider_jobs',
      'exports',
      'consent_events',
      'write_receipts',
      'reminders',
      'profile_setup',
    ])
      assert.equal(contents.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    assert.equal(contents.prepare('SELECT display_name FROM profile').get().display_name, '');
  } finally {
    contents.close();
  }
  await a.service.stop();
  await a.service.start();
  assert.equal(a.service.run(['--check-service']).status, 1);
  assert.equal(a.service.run(['--provision']).status, 1);
  assert.deepEqual((await status(a.user, close.operation, 'ios', true)).body, result.body);
  for (const purpose of ['start', 'reconnect']) {
    const auth = await verifiedClient(s, 'web', purpose, a.user);
    const attempt = await auth.start();
    assert.equal(attempt.body.status, 'unavailable');
    assert.equal('pairingToken' in attempt.body, false);
  }
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM allocations').get().n, 2);
});

test('lost contact leaves a durable, restricted receipt and an explicit retry checks the original account immediately', async (t) => {
  const { s, a, b, android, verify, status, path, db } = await service(t);
  const approval = await verify(a.web, 'closure', { type: 'closure', cleanup: false });
  s.effects.blocked = true;
  const result = await a.web.send('account/closure', {
    body: { operationId: approval.operation, confirm: true, cleanup: false },
    headers: approval.headers,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.active, 'blocked');
  assert.equal(result.body.memory, 'unconfirmed');
  assert.equal(result.body.activeAt, null);
  assert.equal(result.body.id, approval.operation);
  const disk = db();
  try {
    assert.equal(disk.prepare('SELECT count(*) n FROM daily_logs').get().n, 1);
  } finally {
    disk.close();
  }
  s.effects.blocked = false;
  assert.equal((await android.send(path)).status, 401);
  assert.equal((await status(b.user, approval.operation, 'ios', true)).status, 404);
  assert.equal((await status(a.user, approval.operation)).body.active, 'blocked');
  const retried = await status(a.user, approval.operation, 'ios', true);
  assert.equal(retried.body.active, 'removed');
  assert.equal(retried.body.createdAt, result.body.createdAt);
  assert.equal(retried.body.id, approval.operation);
  assert.deepEqual((await status(a.user, approval.operation, 'android')).body, retried.body);
  const erased = db();
  try {
    assert.equal(erased.prepare('SELECT count(*) n FROM daily_logs').get().n, 0);
  } finally {
    erased.close();
  }
});

test('retrying a blocked action cannot expand permission to contact the memory provider', async (t) => {
  const { a, id, revision, verify, remove } = await service(t);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  try {
    db.prepare(
      "INSERT INTO memory_sources(profile_id,source_id,grant_id,document_grant_id,revision) VALUES('owner',?,1,NULL,?)",
    ).run(id, revision);
  } finally {
    db.close();
  }
  const entry = await verify(a.web, 'remove', { type: 'entry', id, revision, cleanup: false });
  const removed = await remove(entry.headers);
  const receipt = removed.body.removal;
  assert.equal(receipt.memory, 'awaiting-approval');
  const retry = (proof, cleanup) =>
    a.web.send('removals/' + receipt.id + '/retry', {
      body: { confirm: true, cleanup },
      headers: proof.headers,
    });
  const local = await verify(a.web, 'retry', undefined, receipt.id);
  assert.equal((await retry(local, true)).status, 403);
  assert.equal((await retry(local, false)).body.memory, 'awaiting-approval');
  const permitted = await verify(a.web, 'retry', { type: 'retry', cleanup: true }, receipt.id);
  assert.equal((await retry(permitted, false)).status, 403);
  assert.equal((await retry(permitted, true)).body.memory, 'blocked');
  assert.equal((await retry(permitted, true)).status, 403);
});
