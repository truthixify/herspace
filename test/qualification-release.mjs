import { speechService, recorded, packet } from './speech-harness.mjs';
import { connectedFriend } from './friend-harness.mjs';
import { reviewAccount } from './review-harness.mjs';
import { boxAccount } from './box-harness.mjs';
import { destination } from './pair-harness.mjs';
import { planner } from './appointments-harness.mjs';
import { untilValue } from './index-harness.mjs';
import { secret } from './identity-harness.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { correlate, compareAccounts } from '../src/qualification/correlation.ts';
import { checkSprite, compareSprites } from '../src/qualification/check.ts';
import { dispatch, smallResult } from '../src/managed/routing.ts';
import { privateServices, pairedClient, verifiedClient } from './route-harness.mjs';
import { modelAccount, routes, select } from './model-harness.mjs';

function unverified(result) {
  assert.notEqual(result.code, 0);
  assert.equal(result.report.qualified, false);
  assert.deepEqual(
    result.report.rows.map((r) => r.id),
    Array.from({ length: 18 }, (_, i) => 'S' + String(i + 1).padStart(2, '0')),
  );
  assert.ok(
    result.report.rows.every((r) => r.positive === 'unverified' && r.boundary === 'unverified'),
  );
}
test('health alone, insecure origins, redirects and unknown actions cannot qualify or authorize writes', async (t) => {
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  let calls = 0;
  const data = { HERSPACE_SPRITE_URL: 'https://hs-isolated.sprites.app' };
  globalThis.fetch = async (url, opts) => {
    calls++;
    assert.equal(url, data.HERSPACE_SPRITE_URL + '/api/health');
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.equal(new Headers(opts.headers).has('authorization'), false);
    return Response.json({ ok: true, mode: 'live' });
  };
  const result = await checkSprite([], data);
  assert.equal(result.report.liveness, true);
  unverified(result);
  for (const arg of ['begin', 'clear', 'unsupported']) unverified(await checkSprite([arg], data));
  for (const url of [
    '',
    data.HERSPACE_SPRITE_URL + '/api/state',
    'https://localhost',
    'http://ordinary.sprites.app',
    'https://hs-isolated.sprites.app@another.sprites.app',
  ])
    unverified(await checkSprite([], { HERSPACE_SPRITE_URL: url }));
  assert.equal(calls, 1);
  for (const response of [
    Response.json({ ok: true, mode: 'preview' }),
    new Response(null, { status: 302 }),
    Response.json({ ok: true, mode: 'live', extra: randomUUID() }),
  ]) {
    globalThis.fetch = async () => response;
    const missing = await checkSprite([], data);
    unverified(missing);
    assert.equal(missing.report.liveness, false);
  }
});
function inspect(s, a, run = randomUUID()) {
  const env = {
    ...s.settings,
    HERSPACE_SPRITE_URL: a.row.url,
    HERSPACE_ACCESS_DB_PATH: s.config.HERSPACE_ACCESS_DB_PATH,
    HERSPACE_QUALIFICATION_REFERENCE: a.row.reference,
    HERSPACE_QUALIFICATION_RUN: run,
  };
  const issue = async (action, id = run) => {
    const request = {
      path: '/internal/qualification',
      method: action ? 'POST' : 'GET',
      headers: { 'idempotency-key': id, ...(action ? { 'content-type': 'application/json' } : {}) },
      body: action ? Buffer.from(JSON.stringify({ run: id, action })) : Buffer.alloc(0),
    };
    const reply = await dispatch(
      s.config.routes,
      a.row,
      request,
      'control',
      AbortSignal.timeout(6000),
    );
    return smallResult(reply, 16384);
  };
  const observe = (change = {}) => checkSprite(['observe'], { ...env, ...change });
  const designate = async () => {
    await a.service.stop();
    Object.assign(a.service.env, {
      HERSPACE_QUALIFICATION_ENVIRONMENT: a.row.environment,
      SPRITE_NAME: a.row.name,
      SPRITE_ID: a.row.sprite,
    });
    await a.service.start();
  };
  return { run, env, issue, observe, designate };
}
test('read-only observation cannot start a run and an ordinary assignment excludes grants and activity', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const { env, run, issue, observe, designate } = inspect(s, a);
  const reads = [];
  s.effects.intercept = async (reply, url, opts) => {
    reads.push([opts.method, url.pathname]);
    return reply;
  };
  const result = await observe();
  unverified(result);
  assert.equal(result.report.liveness, true);
  assert.equal(result.report.designated, false);
  assert.equal(result.report.grants, null);
  assert.deepEqual(reads, [
    ['GET', '/api/health'],
    ['GET', '/internal/qualification'],
  ]);
  unverified(await checkSprite(['begin'], env));
  assert.equal(reads.length, 2);
  await assert.rejects(issue('begin'));
  await designate();
  const local = await checkSprite(['begin'], { ...env, HERSPACE_APPROVED_RUN: run });
  unverified(local);
  assert.equal((await issue()).window, null);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='qualification_window'").get(),
    undefined,
  );
  db.close();
  const before = reads.length;
  unverified(await observe({ HERSPACE_SPRITE_URL: 'https://hs-other.sprites.app' }));
  assert.equal(reads.length, before);
  const id = randomUUID();
  for (const patch of [
    { mode: 'preview' },
    { build: 'f'.repeat(64) },
    { unexpected: id },
    { runtime: '0'.repeat(64) },
    { zeroKeysVerified: false },
  ]) {
    s.effects.intercept = async (reply, url) => {
      if (url.pathname !== '/internal/qualification') return reply;
      const body = await reply.json();
      const headers = new Headers(reply.headers);
      headers.delete('content-length');
      return Response.json({ ...body, ...patch }, { headers });
    };
    const invalid = await observe();
    assert.equal(invalid.code, 1);
    assert.ok(!JSON.stringify(invalid).includes(id));
    unverified(invalid);
  }
});
test('scope binds a single explicit window through restart, with no unrelated calls and no clinical payload', async (t) => {
  const { s, a, role, chat, answer, calls } = await modelAccount(t, 'openai');
  const { run, env, issue, designate, observe } = inspect(s, a);
  await designate();
  await a.web.send('consents');
  const initial = await issue('begin');
  assert.equal(initial.window.sameBuild, true);
  assert.equal(initial.window.differentProcess, false);
  assert.equal(initial.window.requests.length, 0);
  await assert.rejects(issue('begin', randomUUID()));
  await assert.rejects(issue('clear', randomUUID()));
  assert.equal(calls().length, 0);
  const original = 'Please just listen.';
  answer(select('listen', 'listen'));
  assert.equal((await chat(original)).assistance.kind, 'assisted');
  answer(select('listen', 'listen'), {}, { status: 403 });
  assert.equal((await chat(original)).assistance.kind, 'unavailable');
  const report = await issue();
  assert.equal(report.window.started, initial.window.started);
  assert.equal(report.window.observations.openai, 1);
  const [refused, answered] = report.window.journey.turns;
  for (const recorded of [refused, answered]) {
    assert.equal(recorded.intact, true);
    assert.equal(recorded.model, 'openai');
    assert.equal(recorded.requests, 1);
    assert.equal(recorded.screened, true);
    assert.equal(recorded.input, null);
    assert.equal(recorded.output, null);
  }
  assert.notEqual(refused.exchange, answered.exchange);
  assert.equal(refused.result, 'refused');
  assert.equal(refused.decision, null);
  assert.equal(answered.result, 'response');
  assert.ok(answered.decision);
  assert.equal(report.window.journey.initiallyEmpty, false);
  assert.equal(report.window.observations.auditMatches, 0);
  assert.equal(report.window.observations.boxPairs, 0);
  assert.deepEqual(report.window.requests, [
    { purpose: 'model', stage: 'refused', count: 1 },
    { purpose: 'model', stage: 'response', count: 1 },
  ]);
  const check = await observe();
  unverified(check);
  assert.equal(check.report.runtimeMatched, true);
  assert.equal(check.report.processorInventory, true);
  assert.equal(check.report.storage.volume, false);
  assert.equal(check.report.storage.persisted, false);
  assert.equal(check.report.rows.find((r) => r.id === 'S11').localRecords, null);
  assert.equal(calls().length, 2);
  for (const secret of [
    run,
    original,
    a.row.owner,
    a.row.environment,
    a.row.subject,
    a.row.reference,
    a.user,
    a.web.identity,
    a.row.name,
    a.row.sprite,
    role.model,
    role.connection,
    env.SPRITES_ROUTE_TOKEN,
  ])
    assert.ok(!JSON.stringify([check, report]).includes(secret));
  await a.service.stop();
  await a.service.start();
  const after = await issue();
  assert.equal(after.window.differentProcess, true);
  assert.equal(after.window.receipt, initial.window.receipt);
  assert.equal(after.window.observations.openai, 1);
  assert.equal((await issue('clear')).window, null);
  assert.equal((await issue()).window, null);
});

test('a separate declined-only account must author a real entry before the second device can retrieve its revision', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const check = inspect(s, a);
  await check.designate();
  const first = (await check.issue('begin')).window;
  assert.equal(first.journey.initiallyEmpty, true);
  assert.equal(first.journey.entry, null);
  const phone = a.client('android');
  const setup = await phone.captured(
    'profile/setup',
    { goal: 'cycle', declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(setup.status, 200, setup.body.error);
  const after = await check.issue();
  assert.equal(after.grants.length, 7);
  assert.ok(after.grants.every((g) => g.permission === 'declined' && !g.enabled));
  const saved = await phone.captured('logs', { pain_level: 0 });
  assert.equal(saved.status, 200, saved.body.error);
  assert.equal((await phone.send('state')).body.todayLog.id, saved.body.log.id);
  const own = (await check.issue()).window;
  assert.ok(own.journey.entry.writer);
  assert.equal(own.journey.entry.reader, null);
  const other = await s.account();
  assert.equal((await other.web.send('state')).body.todayLog, null);
  assert.deepEqual((await check.issue()).window.journey, own.journey);
  await a.service.stop();
  await a.service.start();
  assert.equal((await a.web.send('state')).body.todayLog.id, saved.body.log.id);
  const proof = (await check.issue()).window;
  assert.equal(proof.differentProcess, true);
  assert.equal(proof.journey.entry.receipt, own.journey.entry.receipt);
  assert.ok(
    proof.journey.entry.reader && proof.journey.entry.reader !== proof.journey.entry.writer,
  );
  assert.equal(proof.journey.noOptionalExchanges, true);
  assert.deepEqual(proof.requests, []);
  const before = correlate(s.db, a.row, check.run, proof);
  assert.equal(before.entry.nativeToWeb, true);
  assert.equal(before.entry.writerRevoked, false);
  assert.throws(() => correlate(s.db, other.row, check.run, proof));
  assert.throws(() => correlate(s.db, a.row, randomUUID(), proof));
  assert.equal(compareAccounts(before, before).distinct, false);
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
  };
  const auth = await s.elevated(a, a.web, 'revoke', phone.id);
  const removed = await a.web.send('devices/' + phone.id, {
    method: 'DELETE',
    headers: auth.headers,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.confirmationPending, false);
  assert.equal((await phone.send('state')).status, 401);
  const revoked = (await check.issue()).window;
  assert.equal(correlate(s.db, a.row, check.run, revoked).entry.writerRevoked, true);
  assert.equal(correlate(s.db, a.row, check.run, proof).entry.writerRevoked, false);
  assert.equal(correlate(s.db, a.row, check.run, revoked).noOptionalExchanges, true);
  for (const value of [a.user, phone.id, phone.identity, a.web.id, saved.body.log.id, other.user])
    assert.ok(!JSON.stringify(proof).includes(value));
  await check.issue('clear');
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    for (const table of ['start', 'entries', 'turns', 'calls', 'window'])
      assert.equal(db.prepare('SELECT COUNT(*) n FROM qualification_' + table).get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM daily_logs').get().n, 1);
  } finally {
    db.close();
  }
});

test('the isolated owner joins a single spoken turn, current source, verified pair and independent audit without disclosing content', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  s.config.WORKOS_AUDIT_STREAM_SECRET = secret();
  s.config.WORKOS_AUDIT_STREAM_SOURCE = 'isolated';
  const check = inspect(s, a);
  await check.designate();
  assert.equal((await check.issue('begin')).window.journey.initiallyEmpty, true);
  const voice = await speechService(t, {
    s,
    a,
    afterSetup: async () => {
      const logged = await a.client('ios').captured('logs', { pain_level: 0 });
      assert.equal(logged.status, 200, logged.body.error);
      const recovery = await verifiedClient(s, 'web', 'reconnect', a.user);
      const offer = await recovery.start();
      assert.equal(offer.body.status, 'ready');
      const web = pairedClient(
        s,
        recovery,
        await recovery.pair(offer.body.pairingToken, { 'x-herspace-scope': a.row.environment }),
      );
      assert.equal(
        (await web.send('history/log/' + logged.body.log.id)).body.value.id,
        logged.body.log.id,
      );
    },
  });
  const v = await connectedFriend(voice);
  const original = await v.outcome();
  const reply = await v.request(recorded(0.35));
  assert.equal(reply.status, 200, reply.body.error);
  const get = async () => (await check.issue()).window.journey;
  const log = await get();
  assert.equal(log.turns.length, 1);
  const turn = log.turns[0];
  assert.equal(turn.intact, true);
  assert.equal(turn.model, 'openai');
  assert.equal(turn.requests, 1);
  assert.equal(turn.result, 'response');
  assert.equal(turn.screened, true);
  assert.equal(turn.changed, true);
  for (const name of ['input', 'output', 'index', 'recall', 'destination', 'decision', 'exchange'])
    assert.match(turn[name], /^[a-f0-9]{64}$/, name);
  assert.equal(log.noOptionalExchanges, false);
  assert.deepEqual(log.documents, []);
  const reviewed = await reviewAccount(t, v);
  assert.equal((await reviewed.use((await reviewed.sync()).body)).status, 200);
  assert.equal((await reviewed.save(1)).status, 200);
  const vault = await destination(t, reviewed);
  const { sources } = await planner(t, vault);
  const dates = { from: '2026-12-01', to: '2026-12-04' };
  const selected = (await sources(dates)).items.find((item) => item.ref.id === vault.record.id);
  assert.ok(selected);
  const saved = await vault.keep(await vault.pick(null, [selected.ref], dates));
  const workos = v.partner.roles.find((item) => item.role === 'workos');
  const route = '/v1/gateway/custom_api/' + workos.connection + '/audit_logs/events';
  vault.raw[route] = { status: 201, body: { success: true } };
  vault.apply();
  await vault.approve('audit');
  const delivered = await vault.deliver(saved);
  assert.equal(delivered.status, 200, delivered.body.error);
  assert.equal(delivered.body.destination, 'box');
  const before = await get();
  assert.equal(before.documents.length, 1);
  const pair = before.documents[0];
  assert.equal(pair.reviewed, true);
  assert.equal(pair.current, true);
  assert.ok(pair.pdf && pair.markdown && pair.pdf !== pair.markdown);
  assert.equal(pair.audit, null);
  const emitted = await untilValue(() => v.partner.requests().find((r) => r.path === route));
  const stream = await s.perform('/api/integrations/workos/audit', {
    navigation: true,
    headers: { authorization: 'Bearer ' + s.config.WORKOS_AUDIT_STREAM_SECRET },
    body: [
      {
        source: 'isolated',
        timestamp: new Date().toISOString(),
        event: { ...emitted.body.event, id: randomUUID() },
      },
    ],
  });
  assert.equal(stream.status, 200);
  const matched = await get();
  assert.ok(matched.documents[0].audit);
  assert.equal(matched.documents[0].receipt, pair.receipt);
  assert.deepEqual(matched.turns[0], turn);
  const window = (await check.issue()).window;
  const joined = correlate(s.db, a.row, check.run, window);
  assert.ok(joined.entry.readerPairedDuringRun && joined.entry.nativeToWeb);
  assert.deepEqual(joined.joinedPairs, [pair.receipt]);
  assert.deepEqual(joined.joinedTurns, [turn.receipt]);
  const doubled = structuredClone(window);
  doubled.journey.turns[0].requests = 2;
  const conflicted = correlate(s.db, a.row, check.run, doubled);
  assert.deepEqual(conflicted.joinedTurns, []);
  assert.equal(conflicted.unmatchedCalls, 1);
  const other = await s.account();
  const refused = inspect(s, other, check.run);
  await refused.designate();
  await refused.issue('begin');
  const device = other.client('android');
  assert.equal(
    (
      await device.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  const daily = await device.captured('logs', { pain_level: 0 });
  assert.equal(daily.status, 200);
  assert.equal((await other.web.send('state')).body.todayLog.id, daily.body.log.id);
  const comparison = correlate(s.db, other.row, check.run, (await refused.issue()).window);
  assert.deepEqual(compareAccounts(joined, comparison), {
    distinct: true,
    startingEntry: true,
    combined: true,
    privateEntry: true,
  });
  assert.equal(compareAccounts(conflicted, comparison).combined, false);
  assert.equal(
    compareAccounts(joined, { ...comparison, identity: joined.identity }).privateEntry,
    false,
  );
  assert.equal(
    compareAccounts(joined, { ...comparison, noOptionalExchanges: false }).privateEntry,
    false,
  );
  assert.equal(compareAccounts(joined, { ...comparison, run: randomUUID() }).distinct, false);
  const local = await compareSprites({
    ...check.env,
    HERSPACE_DECLINED_REFERENCE: other.row.reference,
    HERSPACE_DECLINED_SPRITE_URL: other.row.url,
  });
  assert.equal(local.report.status, 'unverified');
  assert.equal(local.code, 2);
  await refused.issue('clear');
  for (const value of [
    v.question,
    packet.bytes,
    original.id,
    original.copy.remote_id,
    vault.record.id,
    saved.record.id,
    emitted.body.event.targets[0].id,
    vault.name,
    reply.body.replyText,
    reply.body.listenRequestId,
    reply.body.speakRequestId,
  ]) {
    assert.ok(value);
    assert.ok(!JSON.stringify(matched).includes(value));
  }
  const change = await v.phone.send('history/care/' + original.id, {
    method: 'PATCH',
    headers: { 'if-match': '"' + original.revision + '"' },
    body: { helped: -1, pain_after: 6 },
  });
  assert.equal(change.status, 200, change.body.error);
  const retired = await get();
  assert.equal(retired.turns[0].index, null);
  assert.equal(retired.turns[0].recall, null);
  assert.equal(retired.turns[0].decision, null);
  assert.equal(retired.turns[0].output, null);
  assert.equal(retired.documents[0].current, false);
  await check.issue('clear');
});

for (const provider of routes)
  test(
    provider + ' records only the selected model, with an independent receipt for a failed request',
    async (t) => {
      const v = await modelAccount(t, provider);
      const inspector = inspect(v.s, v.a);
      await inspector.designate();
      await inspector.issue('begin');
      const choice = select('listen', 'listen');
      v.answer(choice);
      assert.equal((await v.chat('Please just listen.')).assistance.kind, 'assisted');
      v.answer(choice, {}, { status: 503 });
      assert.equal((await v.chat('Please just listen.')).assistance.kind, 'unavailable');
      const observed = (await inspector.issue()).window;
      assert.equal(observed.journey.turns.length, 2);
      const [failed, accepted] = observed.journey.turns;
      for (const item of [failed, accepted]) {
        assert.equal(item.model, provider);
        assert.equal(item.requests, 1);
        assert.equal(item.intact, true);
        assert.ok(item.exchange && item.destination);
      }
      assert.equal(failed.destination, accepted.destination);
      assert.notEqual(failed.exchange, accepted.exchange);
      assert.equal(failed.result, 'unknown');
      assert.equal(failed.decision, null);
      assert.equal(accepted.result, 'response');
      assert.ok(accepted.decision);
      assert.equal(v.calls().length, 2);
      assert.ok(v.calls().every((r) => r.path === v.path));
      const active = correlate(v.s.db, v.a.row, inspector.run, observed);
      assert.deepEqual(active.joinedTurns, []);
      assert.equal(active.unmatchedCalls, 0);
      assert.ok(!JSON.stringify(active).includes(v.role.model));
      await inspector.issue('clear');
    },
  );

test('comparison requires a separate assignment and never opens a new observation window', async (t) => {
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  let contacted = false;
  globalThis.fetch = async () => {
    contacted = true;
    throw Error('Unexpected request.');
  };
  const env = {
    HERSPACE_SPRITE_URL: 'https://hs-private.sprites.app',
    HERSPACE_ACCESS_DB_PATH: 'unconfigured',
    HERSPACE_QUALIFICATION_RUN: randomUUID(),
    HERSPACE_QUALIFICATION_REFERENCE: randomUUID(),
  };
  const second = {
    HERSPACE_DECLINED_SPRITE_URL: 'https://hs-second.sprites.app',
    HERSPACE_DECLINED_REFERENCE: randomUUID(),
  };
  for (const invalid of [
    {},
    { ...second, HERSPACE_DECLINED_SPRITE_URL: env.HERSPACE_SPRITE_URL },
    { ...second, HERSPACE_DECLINED_REFERENCE: env.HERSPACE_QUALIFICATION_REFERENCE },
  ]) {
    const result = await compareSprites({ ...env, ...invalid });
    assert.equal(result.report.qualified, false);
    assert.equal(result.code, 2);
  }
  assert.equal(contacted, false);
});

test('from a new private check-in to both confirmed Box reads without a report, partial proof or content in the observation', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const check = inspect(s, a);
  await check.designate();
  const first = await check.issue('begin');
  assert.equal(first.window.journey.initiallyEmpty, true);
  const phone = a.client('ios');
  const ready = await phone.captured(
    'profile/setup',
    { goal: 'cycle', declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(ready.status, 200);
  const text = randomUUID();
  const entry = await phone.captured('logs', { free_text: text });
  assert.equal(entry.status, 200);
  const box = await boxAccount(t, { s, a });
  const inspectBriefs = async () => {
    const { window } = await check.issue();
    const result = correlate(s.db, a.row, check.run, window);
    for (const secret of [text, entry.body.log.id, box.route.account, box.route.connection])
      assert.ok(!JSON.stringify(result).includes(secret));
    assert.deepEqual(result.joinedPairs, []);
    return result;
  };
  const visit = await planner(t, { s, a });
  const choice = await visit.pick(null, [{ kind: 'log', id: entry.body.log.id, revision: 1 }]);
  const preview = await visit.post(choice);
  assert.equal(preview.status, 200);
  assert.deepEqual((await inspectBriefs()).entryBriefs, []);
  const local = await visit.post(choice, preview.body.previewId);
  assert.equal(local.status, 200);
  assert.equal(local.body.pdfBase64, preview.body.pdfBase64);
  const kept = await inspectBriefs();
  assert.equal(kept.noOptionalExchanges, true);
  assert.equal(kept.entryBriefs.length, 1);
  const current = kept.entryBriefs[0];
  assert.equal(current.entry, kept.entry.receipt);
  assert.equal(current.revision, 1);
  assert.equal(current.writtenOn, 'ios');
  assert.equal(current.keptOn, 'web');
  assert.equal(current.delivery, null);
  assert.ok(!JSON.stringify(kept).includes(local.body.record.id));
  await box.choose();
  const endpoint = await destination(t, box);
  const send = async () => {
    const file = await endpoint.lookup(local.body.record.id);
    return endpoint.deliver(local.body, file.delivery.offer.approval, a.client('android'));
  };
  endpoint.configure({ rejectMarkdown: true });
  assert.equal((await send()).status, 502);
  assert.equal((await inspectBriefs()).entryBriefs[0].delivery, null);
  await a.service.stop();
  await a.service.start();
  endpoint.configure();
  const sent = await send();
  assert.equal(sent.status, 200, sent.body.error);
  const observed = await inspectBriefs();
  assert.equal(observed.entryBriefs.length, 1);
  const [delivered] = observed.entryBriefs;
  assert.equal(delivered.files, current.files);
  assert.equal(delivered.receipt, current.receipt);
  assert.equal(delivered.delivery?.client, 'android');
  assert.notEqual(delivered.delivery.pdf, delivered.delivery.markdown);
  assert.deepEqual(
    endpoint.writes().map((w) => w.attributes.name.split('.').at(-1)),
    ['pdf', 'md', 'md'],
  );
  const edit = await phone.send('history/log/' + entry.body.log.id, {
    method: 'PATCH',
    headers: visit.version(1),
    body: { free_text: randomUUID() },
  });
  assert.equal(edit.status, 200);
  assert.deepEqual((await inspectBriefs()).entryBriefs, []);
  assert.equal((await check.issue('clear')).window, null);
  for (const table of ['qualification_kept', 'qualification_reads'])
    assert.equal(visit.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
  assert.equal(visit.db.prepare('SELECT count(*) n FROM brief_files').get().n, 1);
});

test('an older active window preserves normal private keeps without adding evidence retroactively', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const check = inspect(s, a);
  await check.designate();
  await check.issue('begin');
  const legacy = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  try {
    legacy.exec('DROP TABLE qualification_reads; DROP TABLE qualification_kept;');
  } finally {
    legacy.close();
  }
  const entry = await a.web.captured('logs', { free_text: randomUUID() });
  assert.equal(entry.status, 200);
  const visit = await planner(t, { s, a });
  const selection = await visit.pick(null, [{ kind: 'log', id: entry.body.log.id, revision: 1 }]);
  const preview = await visit.post(selection);
  assert.equal(preview.status, 200);
  const kept = await visit.post(selection, preview.body.previewId);
  assert.equal(kept.status, 200);
  assert.equal(kept.body.pdfBase64, preview.body.pdfBase64);
  assert.deepEqual((await check.issue()).window.journey.entryBriefs, []);
  assert.equal(
    visit.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='qualification_kept'").get(),
    undefined,
  );
  assert.equal((await check.issue('clear')).window, null);
});

test('the first writer receives no credit for a later correction kept by another client', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const check = inspect(s, a);
  await check.designate();
  await check.issue('begin');
  const entry = await a.client('ios').captured('logs', { free_text: randomUUID() });
  assert.equal(entry.status, 200);
  const visit = await planner(t, { s, a });
  const edit = await a.web.send('history/log/' + entry.body.log.id, {
    method: 'PATCH',
    headers: visit.version(1),
    body: { free_text: randomUUID() },
  });
  assert.equal(edit.status, 200);
  const selection = await visit.pick(null, [{ kind: 'log', id: entry.body.log.id, revision: 2 }]);
  const preview = await visit.post(selection);
  assert.equal(preview.status, 200);
  const kept = await visit.post(selection, preview.body.previewId);
  assert.equal(kept.status, 200);
  assert.deepEqual((await check.issue()).window.journey.entryBriefs, []);
});
