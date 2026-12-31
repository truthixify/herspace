import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { serviceUsage } from '../src/managed/measure.ts';
import { AllocationLedger } from '../src/provisioning/ledger.ts';
import { suspendService, recordCharge, supportReport } from '../src/provisioning/operations.ts';
import { modelAccount, select, routes } from './model-harness.mjs';
import { packet, speechService, recorded } from './speech-harness.mjs';
import { speechMillis } from '../src/connectors/audio.ts';
import { personalExport } from './export-harness.mjs';
import { provisionOwner } from './provision-harness.mjs';
import { deliverHold } from '../src/managed/holds.ts';
import { retireSchedule, reconcileInventory } from '../src/provisioning/coordinator.ts';
import { resumeService } from '../src/provisioning/operations.ts';
import { privateServices, verifiedClient, pairedClient } from './route-harness.mjs';
const today = () => new Date().toISOString().slice(0, 10);
const measure = (s, a) =>
  serviceUsage(
    s.ledger,
    s.config.routes,
    a.row.reference,
    new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    today(),
  );
const evidence = () => randomBytes(32).toString('hex');
const privateReport = (s, a, data, extra = []) => {
  const text = JSON.stringify(data);
  for (const field of [
    a.user,
    a.row.job,
    a.row.environment,
    a.row.owner,
    a.row.name,
    a.row.subject,
    a.row.sprite,
    a.web.id,
    a.web.identity,
    s.settings.SPRITES_ROUTE_TOKEN,
    ...extra,
  ])
    assert.ok(
      field && !text.includes(field),
      'No account, payload or resource identifiers in usage',
    );
};
for (const provider of routes) {
  test(
    provider +
      ' observes actual token fields, missing usage and failure without sending urgent content',
    async (t) => {
      const { s, a, answer, chat, calls, role } = await modelAccount(t, provider);
      const choice = select('listen', 'listen');
      const payload =
        provider === 'anthropic'
          ? {
              usage: {
                input_tokens: 9,
                cache_creation_input_tokens: 6,
                cache_read_input_tokens: 2,
                output_tokens: 8,
              },
            }
          : provider === 'google-gemini'
            ? {
                usageMetadata: {
                  promptTokenCount: 17,
                  candidatesTokenCount: 6,
                  thoughtsTokenCount: 2,
                },
              }
            : { usage: { prompt_tokens: 17, completion_tokens: 8 } };
      answer(choice, payload);
      assert.equal((await chat('Please just listen.')).assistance.kind, 'assisted');
      answer(choice, { usage: { input_tokens: -5, prompt_tokens: -1, completion_tokens: 6 } });
      assert.equal((await chat('Please just listen.')).assistance.kind, 'assisted');
      answer(choice, {}, { status: 503 });
      assert.equal((await chat('Please just listen.')).assistance.kind, 'unavailable');
      assert.equal((await chat('I have sudden severe abdominal pain')).safetyLevel, 'urgent');
      assert.equal(calls().length, 3);
      const result = await measure(s, a);
      privateReport(s, a, result, [
        'Please just listen.',
        role.connection,
        role.model,
        'abdominal',
      ]);
      assert.deepEqual(result.totals, [
        {
          service: provider,
          attempts: 3,
          responses: 3,
          errors: 1,
          retries: 0,
          measured: 1,
          inputTokens: 17,
          outputTokens: 8,
          audioMillis: 0,
          characters: 0,
          characterReceipts: 0,
        },
      ]);
      assert.deepEqual((await measure(s, a)).totals, result.totals);
    },
  );
}
test('voice meters require a full stream and report confirmed characters, never the recording or text', async (t) => {
  const { s, a, apply, request, results, text } = await speechService(t);
  apply(results(), { ...packet, headers: { ...packet.headers, 'dg-char-count': '52' } });
  assert.equal((await request(recorded(0.2))).status, 200);
  const measured = await measure(s, a);
  privateReport(s, a, measured, [text, packet.bytes, packet.headers['dg-request-id']]);
  const [input, output] = measured.totals;
  assert.equal(input.service, 'deepgram-listen');
  assert.equal(input.audioMillis, 1000);
  assert.equal(input.measured, 1);
  assert.equal(output.service, 'deepgram-speak');
  assert.equal(output.characters, 52);
  assert.equal(output.characterReceipts, 1);
  assert.equal(output.audioMillis, 252);
  const buf = Buffer.from(packet.bytes, 'base64');
  assert.equal(speechMillis(buf.subarray(0, -1)), undefined);
  assert.equal(speechMillis(Buffer.concat([buf, buf])), 504);
  const other = await s.account();
  assert.deepEqual((await measure(s, other)).totals, []);
  assert.equal(
    (await a.web.send('internal/usage', { body: { from: today(), through: today() } })).status,
    404,
  );
  await assert.rejects(serviceUsage(s.ledger, s.config.routes, randomUUID(), today(), today()));
  await assert.rejects(
    serviceUsage(s.ledger, s.config.routes, a.row.reference, '2020-01-01', today()),
  );
  s.effects.intercept = async (reply) => {
    const data = await reply.json();
    return Response.json({ ...data, clinical: text }, { headers: reply.headers });
  };
  await assert.rejects(measure(s, a));
});
test('closing intake preserves a current owner’s verified export and deletion', async (t) => {
  const { s, a, transfer, accepted } = await personalExport(t);
  const now = new AllocationLedger(
    s.db,
    { ...s.config.offer, HERSPACE_PILOT_CAPACITY: 1 },
    s.config.intake,
  );
  assert.equal(now.availability().places, 0);
  const declined = now.reserve(randomUUID(), s.config.offer.HERSPACE_PILOT_REVISION);
  assert.equal(declined.status, 'unavailable');
  assert.equal(declined.reserved, 0);
  assert.ok(
    JSON.parse((await transfer('json')).toString()).sources.some(
      (r) => r.source_id === accepted.id,
    ),
  );
  const request = await s.elevated(a, a.web, 'remove', randomUUID(), {
    type: 'entry',
    id: accepted.id,
    revision: accepted.revision,
    cleanup: false,
  });
  const path = 'history/log/' + accepted.id;
  const response = await a.web.send(path, {
    method: 'DELETE',
    headers: { ...request.headers, 'if-match': '"' + accepted.revision + '"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.removal.active, 'removed');
  assert.equal((await a.web.send(path)).status, 404);
});
test('one approved charge is counted once, stops funded work at the ceiling and never affects another owner', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    b = await s.account();
  const ref = a.row.reference,
    period = today().slice(0, 7);
  const fields = [period, 'deepgram', '33', evidence()];
  const confirm = (...args) => recordCharge(s.ledger, ref, args);
  const first = confirm(...fields);
  assert.equal(first.knownExposureCents, 33);
  assert.deepEqual(confirm(...fields), first);
  assert.throws(() => recordCharge(s.ledger, b.row.reference, fields));
  assert.throws(() => confirm(period, 'private content', '33', evidence()));
  assert.throws(() => confirm(period, 'workos', '-33', evidence()));
  const blocked = confirm(period, 'fly-storage', '67', evidence());
  assert.equal(blocked.status, 'suspended');
  assert.equal(blocked.hold.reason, 'budget_reached');
  privateReport(s, a, blocked, [fields.at(-1)]);
  assert.equal((await a.web.send('state')).status, 503);
  assert.equal((await b.web.send('state')).status, 200);
  await assert.rejects(measure(s, a));
  const invoke = (...args) =>
    spawnSync(process.execPath, ['dist/release/provisioner/worker.js', ...args], {
      encoding: 'utf8',
      env: { HERSPACE_ACCESS_DB_PATH: s.config.HERSPACE_ACCESS_DB_PATH },
    });
  const result = invoke('--report', ref);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), blocked);
  const absent = invoke('--report', a.row.owner);
  assert.equal(absent.status, 1);
  assert.equal(absent.stdout, '');
  privateReport(s, a, absent.stderr);
});
test('incident suspension invalidates all devices on only the selected account and queues upstream revocations', async (t) => {
  const s = await privateServices(t),
    a = await s.account(),
    b = await s.account();
  const paired = a.client('android'),
    incident = randomUUID();
  const suspend = () => suspendService(s.ledger, a.row.reference, incident);
  assert.equal((await paired.send('state')).status, 200);
  const held = suspend();
  assert.equal(held.status, 'suspended');
  assert.deepEqual(held, suspend());
  assert.deepEqual(held, supportReport(s.ledger, a.row.reference));
  privateReport(s, a, held, [paired.id]);
  assert.equal(
    s.db
      .prepare('SELECT COUNT(*) n FROM session_revocations WHERE device IN (?,?)')
      .get(a.web.id, paired.id).n,
    4,
  );
  assert.equal((await a.web.send('state')).status, 401);
  assert.equal((await paired.send('state')).status, 401);
  assert.equal((await b.web.send('state')).status, 200);
  assert.throws(() => suspendService(s.ledger, b.row.reference, incident));
  assert.equal(s.ledger.byReference(b.row.reference).status, 'ready');
});
async function fundedOwner(t) {
  const s = await privateServices(t);
  const entry = await verifiedClient(s, 'ios');
  assert.equal((await entry.start()).body.status, 'pending');
  const sample = {
    last_recorded_at: null,
    cpu_time_sec: 0.25,
    reserved_memory_byte_sec: 20,
    storage_byte_sec: 35,
    hot_storage_byte_sec: 1,
    network_ingress_bytes: 36,
    network_egress_bytes: 13,
  };
  const { row, transport, service } = await provisionOwner(t, s, entry.subject, {
    usage: [sample, sample],
  });
  const client = pairedClient(s, entry, await entry.pair((await entry.status()).body.pairingToken));
  const remote = transport.resources.get(row.name);
  remote.spend_limit.spend_estimated_at = new Date().toISOString();
  const report = () => supportReport(s.ledger, row.reference);
  const deliver = () => deliverHold(s.ledger, s.config.routes);
  const stop = () => retireSchedule(s.ledger, transport.fly);
  const recover = (incident) => resumeService(s.ledger, transport.fly, row.reference, incident);
  return { s, row, transport, service, entry, client, remote, report, deliver, stop, recover };
}
test('an interrupted incident acknowledgement keeps access suspended until same-schedule and private-runtime recovery', async (t) => {
  const { s, row, client, service, remote, entry, report, deliver, stop, recover } =
    await fundedOwner(t);
  const operation = randomUUID(),
    value = randomUUID();
  const saved = await client.send('logs', {
    method: 'POST',
    headers: { 'idempotency-key': operation },
    body: {
      clientEventId: operation,
      origin: 'ios',
      timeZone: 'UTC',
      occurredAt: new Date().toISOString(),
      free_text: value,
    },
  });
  assert.equal(saved.status, 200);
  const incident = randomUUID();
  suspendService(s.ledger, row.reference, incident);
  assert.equal((await client.send('state')).status, 401);
  const target = remote.automation.id;
  assert.equal((await stop()).paused, true);
  s.effects.intercept = async (reply, url) => {
    if (url.pathname !== '/internal/hold') return reply;
    await reply.body.cancel();
    throw new Error('Lost acknowledgement');
  };
  await assert.rejects(deliver());
  delete s.effects.intercept;
  assert.equal(report().background.acknowledged, null);
  await assert.rejects(recover(incident));
  assert.equal(service.run(['--scheduled']).status, 1);
  await service.stop();
  await service.start();
  s.db.prepare('UPDATE service_signals SET check_after=0 WHERE job=?').run(row.job);
  assert.deepEqual(await deliver(), { revision: 1, paused: true });
  await assert.rejects(recover(randomUUID()));
  remote.automation.id = randomUUID();
  await assert.rejects(recover(incident));
  await assert.rejects(stop());
  remote.automation.id = target;
  s.db.prepare('UPDATE wake_schedules SET check_after=0 WHERE job=?').run(row.job);
  assert.equal((await stop()).paused, true);
  assert.equal(remote.automation.enabled, false);
  const request = await recover(incident);
  assert.equal(request.status, 'suspended');
  assert.equal(request.background.acknowledged, null);
  assert.equal(await stop(), undefined);
  assert.deepEqual(await deliver(), { revision: 2, paused: false });
  assert.equal(report().status, 'ready');
  assert.equal(report().hold, null);
  assert.equal(service.run(['--scheduled']).status, 0);
  assert.equal((await client.send('state')).status, 401);
  const retry = await verifiedClient(s, 'ios', 'reconnect', entry.user);
  const paired = pairedClient(s, retry, await retry.pair((await retry.start()).body.pairingToken));
  assert.equal((await paired.send('history/log/' + saved.body.log.id)).body.value.free_text, value);
  assert.equal(report().reference, row.reference);
});
test('inventory conservatively combines runtime estimates and actual line items without double billing', async (t) => {
  const { s, row, transport, remote, report, deliver, stop, recover } = await fundedOwner(t);
  remote.spend_limit.month_spend_cents = 60;
  const observe = () => reconcileInventory(s.ledger, transport.fly);
  assert.equal((await observe()).aboveBudget, 0);
  const initial = report();
  const latest = initial.history[0].totals;
  assert.equal(latest.cpuSeconds, 0.5);
  assert.equal(latest.diskByteSeconds, 70);
  assert.equal(initial.knownExposureCents, 60);
  const charge = (provider, cents) =>
    recordCharge(s.ledger, row.reference, [today().slice(0, 7), provider, cents, evidence()]);
  assert.equal(charge('fly-runtime', '58').knownExposureCents, 60);
  assert.equal(charge('fly-storage', '7').knownExposureCents, 67);
  remote.spend_limit.month_spend_cents = 40;
  assert.equal((await observe()).aboveBudget, 0);
  assert.equal(report().knownExposureCents, 67);
  remote.spend_limit.month_spend_cents = 93;
  assert.equal((await observe()).aboveBudget, 1);
  assert.equal(report().hold.reason, 'budget_reached');
  assert.equal((await deliver()).paused, true);
  await stop();
  assert.equal(remote.automation.enabled, false);
  await assert.rejects(recover(report().hold.incident));
  assert.equal(report().status, 'suspended');
});
test('provider spend refusal blocks a ready assignment even while estimates lag', async (t) => {
  const { s, remote, transport, report, stop } = await fundedOwner(t);
  remote.spend_limit.reached = true;
  assert.equal((await reconcileInventory(s.ledger, transport.fly)).aboveBudget, 1);
  assert.equal(report().hold.reason, 'provider_limit');
  assert.equal((await stop()).paused, true);
  assert.equal(remote.automation.enabled, false);
});
