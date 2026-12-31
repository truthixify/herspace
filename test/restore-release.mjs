import { removeTrackingColumns } from './previous-tracking-schema.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, generateKeyPairSync, privateDecrypt, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { rolesFor, qualify, withPartners } from './partner-harness.mjs';
import { indexAccount, untilValue } from './index-harness.mjs';
import { openOwnerStore } from '../src/personal/store.ts';
import { backup } from '../src/personal/archive.ts';

const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' });
const command = (service, args, input, options = {}) =>
  spawnSync(process.execPath, ['dist/release/owner/owner.js', ...args], {
    env: { ...service.env, ...options },
    input,
    timeout: 5000,
  });
function read(result) {
  assert.equal(result.status, 0, result.stderr.toString());
  return JSON.parse(result.stdout.toString());
}
function archive(service) {
  const copy = read(command(service, ['--backup'], publicKey));
  assert.equal(Date.parse(copy.expiresAt) - Date.parse(copy.createdAt), 30 * 86400000);
  return copy;
}
function key(service, id) {
  const value = command(service, ['--wrapped-key', id]);
  assert.equal(value.status, 0, value.stderr.toString());
  return privateDecrypt({ key: pair.privateKey, oaepHash: 'sha256' }, value.stdout);
}
function recover(service, id, overrides) {
  const dek = key(service, id);
  try {
    return command(service, ['--recover', id], dek, overrides);
  } finally {
    dek.fill(0);
  }
}
const archiveFile = (service, id) => service.env.HERSPACE_DB_PATH + '.recovery/' + id + '.hsb';
const stageFiles = (service) =>
  readdirSync(dirname(service.env.HERSPACE_DB_PATH)).filter((f) => f.includes('.restoring-'));

test('a stopped owner recovers the accepted timeline from before deletion without undoing withdrawal or reconnecting a revoked phone', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    { service } = a;
  s.provider.revoke = async (id) => s.trusted.delete(id);
  const p = await withPartners(s, a, [rolesFor(s).find((r) => r.role === 'llm')]);
  assert.equal((await qualify(s, [p.settings])).issues, 0);
  const ios = a.client('ios'),
    android = a.client('android');
  assert.equal(
    (await a.web.captured('profile/setup', { goal: 'cycle' }, randomUUID(), 'PUT')).status,
    200,
  );
  const decision = async () => (await p.decisions()).find((v) => v.purpose === 'model');
  assert.equal((await p.decide(await decision())).status, 200);
  assert.equal((await decision()).enabled, true);
  const keep = randomUUID(),
    retire = randomUUID();
  const first = await android.captured('logs', { free_text: keep });
  const second = await ios.captured('logs', { free_text: retire, pain_level: 7 });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const id = second.body.log.id,
    revision = second.body.receipt.revision;
  const before = (await a.web.send('state')).body;
  const follow = before.reminderSchedule.items.find((r) => r.kind === 'relief_checkin');
  assert.ok(follow);
  const copy = archive(service);
  const bytes = readFileSync(archiveFile(service, copy.id));
  for (const value of ['SQLite format', keep, retire, id]) assert.ok(!bytes.includes(value));
  assert.equal(recover(service, copy.id).status, 1);
  assert.equal((await p.decide(await decision(), false)).status, 200);
  const revoke = await s.elevated(a, a.web, 'revoke', ios.id);
  const removed = await a.web.send('devices/' + ios.id, {
    method: 'DELETE',
    headers: revoke.headers,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.confirmationPending, false);
  const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision,
    cleanup: false,
  });
  const result = await a.web.send('history/log/' + id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(result.status, 200, result.body.error);
  const current = (await a.web.send('history?kind=log')).body.items.map((r) => r.id);
  assert.deepEqual(current, [first.body.log.id]);
  assert.equal((await ios.send('state')).status, 401);
  const calls = p.requests().length;
  await service.stop();
  const started = performance.now();
  const rebuilt = read(recover(service, copy.id));
  assert.equal(rebuilt.suppressed, 1);
  assert.equal(rebuilt.pending, 0);
  assert.equal(rebuilt.timeline, 1);
  const checked = openOwnerStore(service.env.HERSPACE_DB_PATH, service.binding);
  try {
    assert.equal(checked.prepare('SELECT 1 FROM daily_logs WHERE id=?').get(id), undefined);
    assert.equal(
      checked
        .prepare(
          "SELECT granted FROM consent_events WHERE purpose='model' ORDER BY id DESC LIMIT 1",
        )
        .get().granted,
      0,
    );
    assert.ok(checked.prepare('SELECT 1 FROM invalidated_sessions WHERE id=?').get(ios.session));
    assert.equal(
      checked.prepare('SELECT receipt FROM rights.suppressed WHERE source=?').get(id).receipt,
      result.body.removal.id,
    );
    assert.equal(checked.prepare('PRAGMA foreign_key_check').get(), undefined);
  } finally {
    checked.close();
  }
  assert.equal(p.requests().length, calls);
  await service.start();
  const state = await android.send('state');
  const elapsed = Math.ceil(performance.now() - started);
  assert.equal(state.status, 200, state.body.error);
  assert.ok(!JSON.stringify(state.body).includes(retire));
  assert.ok(!state.body.reminderSchedule.items.some((r) => r.id === follow.id));
  assert.deepEqual(
    (await a.web.send('history?kind=log')).body.items.map((r) => r.id),
    current,
  );
  assert.equal((await ios.send('state')).status, 401);
  assert.equal((await ios.send('session')).headers['x-herspace-session'], 'revoked');
  assert.equal((await decision()).enabled, false);
  assert.equal((await a.web.send('history/log/' + id)).status, 404);
  assert.equal(stageFiles(service).length, 0);
  t.diagnostic(
    'Cold rebuild ' +
      rebuilt.elapsedMs +
      ' ms, including restart and first authenticated state ' +
      elapsed +
      ' ms. One accepted entry, one suppression, no pending transfer.',
  );
});

test('a wrong key, modified copy, another assignment, or an older timeline fails before replacing the store', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    { service } = a;
  const file = service.env.HERSPACE_DB_PATH;
  const copy = archive(service);
  const latest = await a.web.captured('logs', { free_text: randomUUID() });
  assert.equal(latest.status, 200);
  await service.stop();
  const original = readFileSync(file);
  const path = archiveFile(service, copy.id),
    encrypted = readFileSync(path);
  const check = () => {
    assert.deepEqual(readFileSync(file), original);
    assert.equal(stageFiles(service).length, 0);
  };
  assert.equal(command(service, ['--recover', copy.id], randomBytes(32)).status, 1);
  check();
  const damaged = Buffer.from(encrypted);
  damaged[42] ^= 1;
  writeFileSync(path, damaged);
  assert.equal(recover(service, copy.id).status, 1);
  check();
  writeFileSync(path, encrypted);
  assert.equal(recover(service, copy.id, { HERSPACE_ENVIRONMENT_ID: randomUUID() }).status, 1);
  check();
  assert.equal(recover(service, copy.id).status, 1);
  check();
  const good = archive(service);
  assert.deepEqual(read(command(service, ['--remove-backup', copy.id])), { erased: 1 });
  assert.equal(existsSync(path), false);
  assert.equal(command(service, ['--wrapped-key', copy.id]).status, 1);
  renameSync(file, file + '.isolated');
  assert.equal(read(recover(service, good.id)).timeline, 1);
  await service.start();
  assert.equal((await a.web.send('history/log/' + latest.body.log.id)).status, 200);
});

test('a real process kill during the disclosure migration leaves the accepted database untouched and cannot replay an alert or send', async (t) => {
  const [v] = await indexAccount(t);
  const { service } = v.a;
  v.plan({ lost: true });
  const { log } = await v.log({ pain_level: 7, symptoms: ['cramps'] });
  const operation = await v.wait(log.id, 'uncertain');
  assert.equal(v.calls('upsert').length, 1);
  assert.equal(v.calls('fetch').length, 0);
  const due = (await v.state()).reminderSchedule.items.find((i) => i.kind === 'relief_checkin');
  assert.ok(due);
  v.db.close();
  await service.stop();
  const file = service.env.HERSPACE_DB_PATH;
  const legacy = openOwnerStore(file, service.binding);
  let copy;
  try {
    legacy.exec(
      removeTrackingColumns +
        'DROP INDEX requests_by_permission; ALTER TABLE consent_events DROP COLUMN terms_json; PRAGMA user_version=27',
    );
    copy = backup(legacy, file, service.binding, publicKey);
  } finally {
    legacy.close();
  }
  await service.start();
  const ack = await v.a.web.captured('reminders/' + encodeURIComponent(due.id) + '/ack');
  assert.equal(ack.status, 200);
  assert.equal(ack.body.status, 'acknowledged');
  await service.stop();
  const before = readFileSync(file);
  const crash = recover(service, copy.id, {
    NODE_OPTIONS: '--import=' + new URL('./interrupt-owner-upgrade.mjs', import.meta.url).href,
  });
  assert.equal(crash.signal, 'SIGKILL');
  assert.deepEqual(readFileSync(file), before);
  const pending = stageFiles(service);
  assert.ok(pending.length > 0);
  const partial = new DatabaseSync(
    file + '.restoring-' + pending[0].split('.restoring-')[1].slice(0, 36),
  );
  try {
    assert.equal(partial.prepare('PRAGMA user_version').get().user_version, 27);
    assert.equal(partial.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(
      partial
        .prepare("SELECT 1 FROM pragma_table_info('consent_events') WHERE name='terms_json'")
        .get(),
      undefined,
    );
  } finally {
    partial.close();
  }
  assert.throws(() => openOwnerStore(file, service.binding), /recovery/);
  assert.equal(read(command(service, ['--discard-interrupted'])).discarded, true);
  assert.equal(stageFiles(service).length, 0);
  assert.deepEqual(readFileSync(file), before);
  const result = read(recover(service, copy.id));
  assert.equal(result.schema, 30);
  assert.equal(result.pending, 1);
  const db = openOwnerStore(file, service.binding);
  const current = () =>
    db.prepare('SELECT * FROM provider_jobs WHERE operation_id=?').get(operation.operation_id);
  try {
    assert.equal(current().status, 'uncertain');
    assert.equal(current().attempts, operation.attempts);
    assert.equal(
      db.prepare('SELECT status FROM reminders WHERE id=?').get(due.id).status,
      'acknowledged',
    );
    assert.equal(v.calls('upsert').length, 1);
    assert.equal(v.calls('fetch').length, 0);
    db.prepare('UPDATE provider_jobs SET next_at=NULL WHERE operation_id=?').run(
      operation.operation_id,
    );
    v.plan();
    await service.start();
    const state = await v.state();
    assert.ok(!state.reminderSchedule.items.some((i) => i.id === due.id));
    await untilValue(() => current().status === 'complete');
    assert.equal(v.calls('upsert').length, 1);
    assert.equal(v.calls('fetch').length, 1);
    assert.equal(current().support_reference, operation.support_reference);
    t.diagnostic(
      'Interrupted schema 27 rolled back before publication. Verified schema ' +
        result.schema +
        ' in ' +
        result.elapsedMs +
        ' ms with the same pending operation and one readback.',
    );
  } finally {
    db.close();
  }
});

test('closure removes an existing encrypted archive and its wrapped key, blocks recreation and leaves external expiry unverified', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    { service } = a;
  const file = service.env.HERSPACE_DB_PATH;
  const copy = archive(service);
  const archivePath = archiveFile(service, copy.id);
  assert.equal(existsSync(archivePath), true);
  const proof = await s.elevated(a, a.web, 'closure', randomUUID(), {
    type: 'closure',
    cleanup: false,
  });
  const result = await a.web.send('account/closure', {
    headers: proof.headers,
    body: { operationId: proof.operation, cleanup: false, confirm: true },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.active, 'removed');
  assert.equal(result.body.backups, 'suppressed');
  assert.equal(existsSync(archivePath), false);
  const records = new DatabaseSync(file + '.rights', { readOnly: true });
  try {
    const available = records
      .prepare('SELECT erased,wrapped IS NULL AS retired FROM archives WHERE id=?')
      .get(copy.id);
    assert.equal(available.retired, 1);
    assert.ok(available.erased >= Date.parse(result.body.createdAt));
    assert.ok(available.erased <= Date.parse(result.body.activeAt));
    t.diagnostic(
      'One local archive unlinked and key cleared in ' +
        (available.erased - Date.parse(result.body.createdAt)) +
        ' ms from closure. No external expiry inferred.',
    );
  } finally {
    records.close();
  }
  assert.equal(command(service, ['--backup'], publicKey).status, 1);
  assert.equal(command(service, ['--wrapped-key', copy.id]).status, 1);
  await service.stop();
  assert.equal(command(service, ['--recover', copy.id], randomBytes(32)).status, 1);
});

test('a missing, foreign or rolled-back protection file never opens normal routing, scheduling or enrollment', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    b = await s.account();
  const service = a.service,
    file = service.env.HERSPACE_DB_PATH,
    rights = file + '.rights';
  const first = await a.web.captured('logs', { free_text: randomUUID() });
  await service.stop();
  const prior = readFileSync(rights),
    record = readFileSync(file);
  await service.start();
  const { log, receipt } = first.body;
  const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
    type: 'entry',
    id: log.id,
    revision: receipt.revision,
    cleanup: false,
  });
  assert.equal(
    (
      await a.web.send('history/log/' + log.id, {
        method: 'DELETE',
        headers: { ...proof.headers, 'if-match': '"' + receipt.revision + '"' },
        body: { confirm: true, cleanup: false },
      })
    ).status,
    200,
  );
  await service.stop();
  const accepted = readFileSync(file),
    current = readFileSync(rights);
  renameSync(rights, rights + '.preserved');
  assert.throws(() => openOwnerStore(file, service.binding));
  assert.equal(command(service, ['--protect-store']).status, 1);
  assert.equal(command(service, ['--scheduled']).status, 1);
  assert.equal(command(service, ['--provision']).status, 1);
  assert.equal(existsSync(rights), false);
  await b.service.stop();
  writeFileSync(rights, readFileSync(b.service.env.HERSPACE_DB_PATH + '.rights'), { mode: 0o600 });
  assert.throws(() => openOwnerStore(file, service.binding));
  writeFileSync(rights, prior);
  assert.throws(() => openOwnerStore(file, service.binding), /recovery/);
  assert.deepEqual(readFileSync(file), accepted);
  writeFileSync(file, record);
  await service.start();
  assert.equal((await a.web.send('state')).status, 503);
  assert.equal((await a.web.send('history/log/' + log.id)).status, 503);
  await service.stop();
  writeFileSync(file, accepted);
  writeFileSync(rights, current);
  await service.start();
  assert.equal((await a.web.send('history/log/' + log.id)).status, 404);
  assert.equal((await a.web.send('state')).status, 200);
});

test('a refused first-time protection request leaves an older protected disk at its original version', async (t) => {
  const s = await privateServices(t);
  const { service } = await s.account();
  await service.stop();
  const file = service.env.HERSPACE_DB_PATH;
  const db = new DatabaseSync(file);
  try {
    db.exec(removeTrackingColumns);
    db.exec('PRAGMA user_version = 28');
  } finally {
    db.close();
  }
  const prior = readFileSync(file);
  const ledger = readFileSync(file + '.rights');
  assert.equal(command(service, ['--protect-store']).status, 1);
  assert.ok(readFileSync(file).equals(prior));
  assert.ok(readFileSync(file + '.rights').equals(ledger));
  renameSync(file + '.rights', file + '.saved-register');
  assert.equal(command(service, ['--protect-store']).status, 1);
  assert.ok(readFileSync(file).equals(prior));
  assert.equal(existsSync(file + '.rights'), false);
  renameSync(file + '.saved-register', file + '.rights');
  await service.start();
  const report = read(service.run(['--check-service']));
  assert.equal(report.schema, 30);
  assert.equal(report.ready, true);
});
