import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AllocationLedger } from '../src/provisioning/ledger.ts';
import { reviewCheck } from '../src/qualification/intake.ts';
import { fingerprint, reviewRecord } from './intake-harness.mjs';
import { pairedClient, privateServices, verifiedClient } from './route-harness.mjs';

async function intake(t) {
  let check;
  const s = await privateServices(t, (now, offer) => check?.(now, offer));
  const file = join(s.root, 'decision.json');
  const env = {
    ...s.settings,
    ...s.config.offer,
    HERSPACE_ACCESS_ORIGIN: s.config.HERSPACE_ACCESS_ORIGIN,
    HERSPACE_INTAKE_FILE: file,
    HERSPACE_INTAKE_LOCALE: 'en-GB',
  };
  const record = reviewRecord(env);
  const issue = (value = record, changes = {}) => {
    const bytes = JSON.stringify(value);
    writeFileSync(file, bytes, { mode: 0o600 });
    const selected = { ...env, HERSPACE_INTAKE_SHA256: fingerprint(bytes), ...changes };
    check = reviewCheck(selected);
    const worker = new AllocationLedger(s.db, undefined, reviewCheck(selected, true));
    return { check, worker, selected };
  };
  const claim = (worker) =>
    worker.claim(s.config.routes.image, s.config.routes.organization, s.config.routes.keyId);
  return { s, file, record, issue, claim };
}

test('new enrollment needs current protected review records on both lookup and submission', async (t) => {
  const { s, record, file, issue } = await intake(t);
  const user = await verifiedClient(s, 'ios');
  const session = async () => (await s.perform('/api/session')).body;
  const status = async () => (await s.perform('/availability.json')).body;
  const closed = async () => {
    assert.equal((await status()).enrollment, 'closed');
    const body = await session();
    assert.equal(body.capabilities.reconnect, true);
    assert.equal(body.capabilities.enroll, false);
    assert.equal(body.enrollment, null);
    assert.equal((await user.status()).body.enrollment, undefined);
    assert.equal((await user.start()).status, 409);
    assert.equal(s.ledger.lookup(user.subject), undefined);
  };
  await closed();
  issue();
  assert.equal((await status()).enrollment, 'open');
  const available = await user.status();
  assert.equal(available.body.enrollment.places, 5);
  assert.equal((await session()).capabilities.enroll, true);
  for (const raw of [available.body, await session(), await status()]) {
    const text = JSON.stringify(raw);
    for (const item of [
      record.contact,
      record.processors.box.evidenceSha256,
      record.referrals.emergency.destination,
      record.ownerImage,
    ])
      assert.equal(text.includes(item), false);
  }
  chmodSync(file, 0o644);
  await closed();
  chmodSync(file, 0o600);
  writeFileSync(file, JSON.stringify(record) + ' ');
  await closed();
  issue();
  const other = file + '.old';
  renameSync(file, other);
  await closed();
  symlinkSync(other, file);
  await closed();
  renameSync(file, file + '.link');
  linkSync(other, file);
  await closed();
  assert.equal(s.effects.paths.length, 0);
  assert.deepEqual(s.db.prepare('SELECT * FROM enrollment_reviews').all(), []);
});

test('every rule family, referral, processor and operational review must match the candidate and region', async (t) => {
  const { s, record, issue } = await intake(t);
  const blocked = (mutate, changes) => {
    const value = structuredClone(record);
    mutate(value);
    issue(value, changes);
    assert.equal(s.ledger.availability(), null);
  };
  for (const family of ['clinical', 'processors', 'operations', 'referrals']) {
    for (const key of Object.keys(record[family])) {
      blocked((copy) => delete copy[family][key]);
      blocked((copy) => (copy[family][key].decision = 'unsupported'));
    }
  }
  for (const field of ['reviewer', 'qualification', 'version', 'evidenceSha256'])
    blocked((copy) => (copy.clinical.maternal[field] = ''));
  for (const field of [
    'webSha256',
    'ownerImage',
    'locale',
    'safetyVersion',
    'origin',
    'organization',
    'revision',
    'support',
    'contact',
    'schema',
    'from',
    'until',
  ])
    blocked((copy) => delete copy[field]);
  blocked((copy) => (copy.webSha256 = fingerprint(randomUUID())));
  blocked((copy) => (copy.clinical.uncertainInput.version = 'old'));
  blocked((copy) => (copy.processors.authkit.decision = 'withdrawn'));
  blocked((copy) => (copy.operations.deletion.decision = 'declined'));
  blocked(
    (copy) => (copy.operations.recovery.decidedAt = new Date(Date.now() + 100000).toISOString()),
  );
  blocked(
    (copy) => (copy.referrals.maternity.checkedAt = new Date(Date.now() + 100000).toISOString()),
  );
  blocked((copy) => (copy.referrals.emergency.source = 'http://service.invalid'));
  blocked((copy) => (copy.from = copy.until));
  blocked((copy) => (copy.support = 'other@example.invalid'));
  blocked((copy) => (copy.revision = 'older'));
  blocked((copy) => (copy.organization = 'other'));
  blocked((copy) => (copy.locale = 'en-US'));
  blocked((copy) => (copy.locale = 'fr-FR'), { HERSPACE_INTAKE_LOCALE: 'fr-FR' });
  blocked(() => {}, { HERSPACE_INTAKE_SHA256: '' });
  blocked(() => {}, { HERSPACE_INTAKE_FILE: 'relative' });
  const risk = { id: randomUUID(), status: 'open', risk: 'high' };
  for (const status of ['open', 'fixed', 'verified'])
    blocked((copy) => copy.issues.push({ ...risk, status }));
  blocked((copy) => copy.issues.push({ ...risk, risk: 'critical' }));
  const resolution = { ...risk, status: 'verified', verification: record.operations.recovery };
  blocked((copy) => copy.issues.push(resolution, resolution));
  const { check } = issue({ ...record, issues: [resolution] });
  assert.equal(s.ledger.availability().places, 5);
  assert.equal(check(Date.parse(record.clinical.maternal.expiresAt), s.config.offer), undefined);
  assert.equal(s.db.prepare('SELECT count(*) n FROM allocations').get().n, 0);
});

test('withdrawal and candidate changes block unclaimed or interrupted provisioning without reassignment', async (t) => {
  const { s, record, file, issue, claim } = await intake(t);
  const { worker, selected } = issue();
  const person = await verifiedClient(s);
  assert.equal((await person.start()).body.status, 'pending');
  const row = s.ledger.lookup(person.subject);
  const receipt = s.db.prepare('SELECT * FROM enrollment_reviews WHERE job=?').get(row.job);
  assert.equal(receipt.decision, selected.HERSPACE_INTAKE_SHA256);
  assert.equal(receipt.locale, record.locale);
  assert.equal(s.db.prepare('SELECT count(*) n FROM enrollment_reviews').get().n, 1);
  const alternate = issue({ ...record, contact: 'Replacement test contact' }).worker;
  assert.equal(claim(worker), undefined);
  assert.equal(claim(alternate), undefined);
  issue();
  const job = claim(worker);
  assert.equal(job.job, row.job);
  renameSync(file, file + '.withdrawn');
  assert.throws(() => worker.issuing(job));
  assert.equal(worker.lookup(person.subject).creation, 'new');
  worker.fail(job, 'review_required');
  assert.equal(worker.lookup(person.subject).reference, row.reference);
  assert.equal(s.effects.paths.length, 0);
});

test('closing intake retains normal access, identity checks and deletion rights for a current owner', async (t) => {
  const { s, issue, file } = await intake(t);
  issue();
  const owner = await s.account();
  assert.equal(
    (
      await owner.web.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  const log = await owner.web.captured('logs', { energy_level: 3 });
  assert.equal(log.status, 200);
  renameSync(file, file + '.withdrawn');
  assert.equal(s.ledger.availability(), null);
  assert.equal((await owner.web.send('state')).status, 200);
  assert.equal((await owner.web.send('session')).body.authenticated, true);
  assert.equal((await s.perform('/api/state')).status, 401);
  const returning = await verifiedClient(s, 'ios', 'reconnect', owner.user);
  const found = await returning.start();
  assert.equal(found.body.status, 'ready');
  const nextDevice = pairedClient(s, returning, await returning.pair(found.body.pairingToken));
  assert.equal((await nextDevice.send('session')).body.scope, owner.row.environment);
  assert.equal((await nextDevice.send('state')).status, 200);
  const id = log.body.log.id;
  const revision = log.body.receipt.revision;
  const authorization = await s.elevated(owner, owner.web, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision,
    cleanup: false,
  });
  const removed = await owner.web.send('history/log/' + id, {
    method: 'DELETE',
    headers: { ...authorization.headers, 'if-match': '"' + revision + '"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removal.active, 'removed');
  assert.equal((await owner.web.send('history/log/' + id)).status, 404);
  const visitor = await verifiedClient(s);
  assert.equal((await visitor.start()).status, 409);
  assert.equal(s.ledger.lookup(visitor.subject), undefined);
  assert.equal((await owner.web.send('state')).status, 200);
  assert.equal(s.db.prepare('SELECT count(*) n FROM allocations').get().n, 1);
});
