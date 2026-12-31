import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pushHarness, success, apple } from './delivery-harness.mjs';
import { addDays, localTime } from '../src/domain/dates.ts';

const list = async (client, suffix = '') => success(await client.send('inbox' + suffix));
const family = async (client, category) =>
  (await list(client)).items.filter((i) => i.category === category);
const choose = (client, item, action, extra = {}, event) =>
  client.captured(
    'inbox/' + item.id + '/action',
    { action, revision: item.revision, ...extra },
    event,
  );
const preference = (client, category, enabled, revision = 0) =>
  client.captured('inbox/preferences', { category, enabled, revision }, randomUUID(), 'PUT');
const resolve = (client, { marker, revision }) =>
  client.send('inbox/resolve', { body: { marker, revision } });
const revise = (client, path, revision, body) =>
  client.send(path, { method: 'PATCH', headers: { 'if-match': '"' + revision + '"' }, body });
const localAfternoon = () =>
  Intl.supportedValuesOf('timeZone').find((zone) =>
    localTime(new Date(), zone).time.startsWith('13:'),
  );

test('the same delivered follow-up has one action receipt across devices, survives restart and cannot open under a different account', async (t) => {
  const { a, s, schedule, phones, state } = await pushHarness(t);
  const other = await s.account();
  const { ios, android } = phones;
  const { arrive, log, item } = await schedule();
  assert.equal((await resolve(a.web, item)).status, 409);
  await arrive();
  const [alert] = await family(ios.client, 'followup');
  assert.ok(alert);
  assert.equal(alert.marker, item.marker);
  assert.deepEqual(success(await resolve(android.client, alert)), alert);
  assert.deepEqual(await family(a.web, 'followup'), [alert]);
  assert.ok(!JSON.stringify(alert).includes(log.id));
  assert.equal(
    (
      await other.web.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  assert.equal((await resolve(other.web, alert)).status, 409);
  assert.equal((await choose(other.web, alert, 'open')).status, 409);
  const opened = success(await choose(a.web, alert, 'open'));
  assert.deepEqual(opened.destination, { kind: 'log', id: log.id, version: 1 });
  assert.equal(opened.receipt.revision, alert.revision);
  assert.equal((await family(android.client, 'followup'))[0].openedAt, opened.actedAt);
  const stamp = { origin: 'ios', occurredAt: new Date().toISOString() },
    event = randomUUID();
  const results = (
    await Promise.all([ios.client, a.web].map((c) => choose(c, alert, 'acknowledge', stamp, event)))
  ).map(success);
  assert.deepEqual(results.map((r) => r.receipt.replayed).sort(), [false, true]);
  assert.equal(results[0].actedAt, results[1].actedAt);
  assert.equal(results[0].receipt.entryId, alert.id);
  assert.equal((await choose(android.client, alert, 'dismiss', stamp, event)).status, 409);
  assert.equal((await choose(android.client, alert, 'acknowledge')).status, 409);
  assert.equal((await resolve(a.web, alert)).status, 409);
  await a.service.stop();
  await a.service.start();
  assert.equal(
    success(await choose(android.client, alert, 'acknowledge', stamp, event)).receipt.replayed,
    true,
  );
  assert.deepEqual(await family(a.web, 'followup'), []);
  assert.ok(!(await state()).reminders.some((r) => r.id === item.id));
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM inbox_actions WHERE action='acknowledge' AND item_id=?")
        .get(alert.id).n,
      1,
    );
  } finally {
    db.close();
  }
});

test('snoozes move the original reminder once, and source changes invalidate even a retried open', async (t) => {
  const { a, schedule, phones, state } = await pushHarness(t);
  const { arrive, item, log } = await schedule();
  await arrive();
  const [entry] = await family(a.web, 'followup');
  assert.ok(entry);
  const request = { origin: 'web', occurredAt: new Date().toISOString() },
    event = randomUUID();
  success(await choose(a.web, entry, 'open', request, event));
  assert.equal((await choose(a.web, entry, 'snooze')).status, 422);
  assert.equal(
    (
      await choose(a.web, entry, 'snooze', {
        snoozeMinutes: 1,
        occurredAt: new Date(Date.now() - 120000).toISOString(),
      })
    ).status,
    409,
  );
  const later = success(await choose(phones.ios.client, entry, 'snooze', { snoozeMinutes: 15 }));
  assert.equal(later.destination, undefined);
  assert.equal((await choose(phones.android.client, entry, 'acknowledge')).status, 409);
  const moved = (await state()).reminderSchedule.items.find((i) => i.id === item.id);
  assert.ok(moved && moved.marker !== item.marker && moved.status === 'snoozed');
  success(await revise(a.web, 'history/log/' + log.id, 1, { pain_level: 2 }));
  assert.equal((await resolve(phones.android.client, entry)).status, 409);
  assert.equal((await choose(a.web, entry, 'open', request, event)).status, 409);
  assert.ok(!(await state()).reminderSchedule.items.some((i) => i.id === item.id));
});

test('a dismissed device change stays retired and a new device creates a fresh private access update', async (t) => {
  const { a, phones, actions, drain, receipt } = await pushHarness(t);
  const { ios, android } = phones;
  const [previous] = await family(a.web, 'access');
  assert.ok(previous);
  success(await choose(a.web, previous, 'dismiss'));
  assert.deepEqual(await family(ios.client, 'access'), []);
  success(await ios.enable(apple()));
  a.client('web');
  const [item] = await family(android.client, 'access');
  assert.equal(item.id, previous.id);
  assert.ok(item.revision > previous.revision);
  assert.notEqual(item.marker, previous.marker);
  await drain();
  const row = receipt(ios, item.marker);
  assert.equal(row.status, 'accepted');
  const notice = actions.requests.find((r) => r.notice.reference === row.ref).notice;
  assert.deepEqual(Object.keys(notice).sort(), ['expires', 'reference']);
  const result = success(await ios.observed(row.ref, 'opened'));
  const opened = receipt(ios, item.marker);
  assert.ok(opened.tapped >= row.dispatched);
  assert.equal(opened.observed, null, 'A tap is not a foreground observation');
  assert.equal(success(await resolve(ios.client, result)).id, item.id);
  assert.equal(success(await choose(ios.client, item, 'open')).destination.kind, 'devices');
  assert.equal((await preference(a.web, 'access', true)).status, 409);
  success(await preference(a.web, 'access', false));
  assert.equal((await preference(ios.client, 'access', false, 1)).status, 409);
  assert.equal((await resolve(ios.client, item)).status, 409);
  assert.equal(success(await ios.observed(row.ref, 'opened')).current, false);
  assert.equal(receipt(ios, item.marker).tapped, opened.tapped);
  assert.equal(receipt(ios, item.marker).observed, null);
  assert.equal((await preference(android.client, 'access', true)).status, 409);
  assert.equal(success(await preference(ios.client, 'access', true, 1)).receipt.revision, 2);
  assert.deepEqual(await family(a.web, 'access'), []);
});

test('a period correction withdraws preparation and opting out of daily breaks cancels scheduled and due reminders', async (t) => {
  const { a, phones, change, state } = await pushHarness(t);
  await change({ timezone: localAfternoon() });
  const day = (await state()).date;
  const saved = success(
    await a.web.captured('periods', { start_date: addDays(day, -26), flow_intensity: 'light' }),
  );
  const [period] = await family(a.web, 'period');
  assert.ok(period);
  assert.equal(
    success(await choose(phones.ios.client, period, 'open')).destination.kind,
    'calendar',
  );
  success(
    await revise(a.web, 'history/period/' + saved.receipt.entryId, 1, {
      start_date: addDays(day, -10),
    }),
  );
  assert.equal((await resolve(phones.android.client, period)).status, 409);
  const [routine] = await family(phones.android.client, 'routine');
  assert.ok(routine);
  assert.equal(success(await choose(a.web, routine, 'open')).destination.kind, 'checkin');
  success(await preference(phones.ios.client, 'routine', false));
  assert.deepEqual(await family(a.web, 'routine'), []);
  assert.ok(
    !(await state()).reminderSchedule.items.some((r) =>
      ['hydration', 'gentle_checkin'].includes(r.kind),
    ),
  );
  success(await preference(a.web, 'routine', true, 1));
  assert.equal((await resolve(a.web, routine)).status, 409);
  assert.ok(!(await state()).reminders.some((r) => r.kind === 'hydration'));
  assert.ok((await state()).reminderSchedule.items.some((r) => r.kind === 'hydration'));
});

test('changing pregnancy dates or pausing retires the earlier routine without leaving an episode link', async (t) => {
  const { a, phones, change, state } = await pushHarness(t);
  await change({ timezone: localAfternoon() });
  const day = (await state()).date;
  const start = success(await a.web.captured('pregnancies', { dueDate: addDays(day, 160) }));
  const update = (result, action, rest = {}) =>
    revise(a.web, 'pregnancies/' + result.episode.id, result.episode.revision, { action, ...rest });
  const current = success(await update(start, 'preferences', { reminders: true, prenatal: true }));
  const [before] = await family(phones.ios.client, 'pregnancy');
  assert.ok(before);
  assert.deepEqual(success(await choose(a.web, before, 'open')).destination, { kind: 'episode' });
  const next = success(await update(current, 'dates', { dueDate: addDays(day, 130) }));
  assert.equal((await resolve(phones.android.client, before)).status, 409);
  const [after] = await family(a.web, 'pregnancy');
  assert.ok(after && after.marker !== before.marker);
  success(await update(next, 'pause'));
  assert.equal((await choose(phones.ios.client, after, 'open')).status, 409);
  assert.deepEqual(await family(a.web, 'pregnancy'), []);
});

test('a fresh export belongs only to the requesting device and a download retires the review link', async (t) => {
  const { a, phones, s } = await pushHarness(t);
  const ticket = await s.elevated(a, a.web, 'export', randomUUID(), {
    type: 'export',
    format: 'text',
  });
  const copy = success(
    await a.web.send('exports', {
      body: { operationId: ticket.operation, format: 'text' },
      headers: ticket.headers,
    }),
  );
  const [entry] = await family(a.web, 'records');
  assert.ok(entry);
  assert.deepEqual(success(await choose(a.web, entry, 'open')).destination, {
    kind: 'export',
    id: copy.id,
  });
  assert.equal(entry.expiresAt, copy.expiresAt);
  assert.deepEqual(await family(phones.ios.client, 'records'), []);
  assert.equal((await choose(phones.android.client, entry, 'open')).status, 409);
  assert.equal((await a.web.send('exports/' + copy.id + '/download')).status, 200);
  assert.equal((await resolve(a.web, entry)).status, 409);
  assert.deepEqual(await family(a.web, 'records'), []);
});

test('sharing changes expose only current access settings after sign-in', async (t) => {
  const { a, s, phones } = await pushHarness(t);
  const { withPartners, qualify } = await import('./partner-harness.mjs');
  const { decide, decisions, settings } = await withPartners(s, a);
  assert.equal((await qualify(s, [settings])).issues, 0);
  const voice = async () => (await decisions()).find((c) => c.purpose === 'voice');
  success(await decide(await voice()));
  const before = (await family(phones.ios.client, 'access')).find(
    (i) => i.actionLabel === 'Review sharing',
  );
  assert.ok(before);
  assert.equal(success(await choose(a.web, before, 'open')).destination.kind, 'sharing');
  assert.ok(!JSON.stringify(before).includes('voice'));
  success(await decide(await voice(), false));
  assert.equal((await resolve(a.web, before)).status, 409);
  const after = (await family(phones.android.client, 'access')).find((i) => i.id === before.id);
  assert.ok(after.revision > before.revision);
  assert.equal(success(await choose(a.web, after, 'open')).destination.kind, 'sharing');
});

test('only an approved repeated pattern can enter the inbox, and retired evidence and dismissals stay private', async (t) => {
  const { a, phones } = await pushHarness(t);
  const record = async (helped) => {
    const id = success(
      await a.web.captured('relief/sessions', { action: 'start', activity_id: 'slow-breath' }),
    ).session.id;
    success(
      await a.web.captured('relief/sessions', { id, action: 'complete', revision: 1, helped }),
    );
    return id;
  };
  const source = await record(-1);
  await record(1);
  await record(1);
  const pin = async () => {
    const [summary] = success(await a.web.send('patterns')).items;
    assert.equal(summary.strength, 'repeated');
    const event = randomUUID();
    success(
      await a.web.send('patterns/' + summary.id, {
        method: 'PATCH',
        headers: { 'if-match': '"' + summary.revision + '"', 'idempotency-key': event },
        body: {
          action: 'pin',
          clientEventId: event,
          occurredAt: new Date().toISOString(),
          timeZone: 'UTC',
          origin: 'web',
        },
      }),
    );
    return summary.id;
  };
  const id = await pin();
  assert.deepEqual(await family(a.web, 'patterns'), []);
  success(await preference(a.web, 'patterns', true));
  const [entry] = await family(phones.android.client, 'patterns');
  assert.ok(entry);
  assert.deepEqual(success(await choose(a.web, entry, 'open')).destination, {
    kind: 'pattern',
    id,
  });
  success(await choose(phones.ios.client, entry, 'dismiss'));
  success(await preference(a.web, 'patterns', false, 1));
  success(await preference(a.web, 'patterns', true, 2));
  assert.deepEqual(await family(a.web, 'patterns'), []);
  success(await revise(a.web, 'history/care/' + source, 1, { helped: 1 }));
  await pin();
  const [newer] = await family(a.web, 'patterns');
  assert.ok(newer && newer.revision > entry.revision);
  success(await revise(a.web, 'history/care/' + source, 2, { helped: 0 }));
  assert.equal((await resolve(a.web, newer)).status, 409);
  assert.equal((await choose(phones.ios.client, newer, 'open')).status, 409);
});

test('a report becomes actionable after import, and a later version retires access to a dependent visit brief', async (t) => {
  const { boxAccount } = await import('./box-harness.mjs');
  const { a, sync, load, choose: configure, document, list: put, apply } = await boxAccount(t);
  const first = document();
  put('22', [first.file]);
  apply();
  await configure({ briefs: null });
  const selection = success(await sync()).entries[0].selection;
  const record = success(await load(selection)).record;
  const phone = a.client('ios');
  const [report] = await family(phone, 'records');
  assert.ok(report);
  assert.deepEqual(success(await choose(a.web, report, 'open')).destination, {
    kind: 'report',
    id: record.id,
    version: 1,
  });
  success(
    await a.web.send('vault/records/' + record.id + '/review', {
      headers: { 'if-match': '"1"' },
      body: { sourceVersion: 1, decisions: [{ index: 0, action: 'confirm' }] },
    }),
  );
  assert.equal((await resolve(phone, report)).status, 409);
  const preview = success(await a.web.send('vault/visit-brief', { body: { saveToBox: false } }));
  const [brief] = await family(a.client('android'), 'records');
  assert.ok(brief);
  assert.equal(success(await choose(phone, brief, 'open')).destination.id, preview.record.id);
  put('22', [document({ version: '2001' }).file]);
  apply();
  success(await sync());
  assert.equal((await resolve(phone, brief)).status, 409);
  assert.deepEqual(await family(a.web, 'records'), []);
});

async function advanceOwner(a, at, callback) {
  const { openDatabase } = await import('../src/storage/db.ts');
  const { repositories } = await import('../src/storage/repositories.ts');
  const { EventBus } = await import('../src/domain/events.ts');
  const { runSchedulerTick } = await import('../src/domain/scheduler.ts');
  const { scheduleFor } = await import('../src/domain/schedule.ts');
  const { openInbox } = await import('../src/server/inbox.ts');
  await a.service.stop();
  const db = openDatabase(a.service.env.HERSPACE_DB_PATH);
  try {
    const store = repositories(db),
      events = new EventBus(),
      profile = store.profiles.get('owner'),
      now = new Date(at);
    runSchedulerTick(now, db, events, profile.id);
    scheduleFor(store, profile, now, events);
    const scope = { db, store, events, profile, now };
    const audience = (client) => ({ device: client.id, environment: a.row.environment });
    const read = (client, category) =>
      openInbox(scope, audience(client), new URLSearchParams()).items.filter(
        (i) => i.category === category,
      );
    await callback(read, scope, audience);
  } finally {
    db.close();
    await a.service.start();
  }
}

test('a visit opens one current checklist, updates when moved and cannot be used after cancellation or expiry', async (t) => {
  const { planner } = await import('./appointments-harness.mjs');
  const { a, day, plan, state, edit } = await planner(t);
  const ios = a.client('ios'),
    pixel = a.client('android');
  let visit = success(await a.web.captured('appointments', plan)).appointment;
  const due = async () =>
    (await state()).reminderSchedule.items.find((i) => i.kind === 'appointment_prep');
  const first = await due();
  const move = success(
    await edit(visit, { reminder: { date: day(2), time: '12:00' } }, pixel),
  ).appointment;
  const next = await due();
  assert.notEqual(first.marker, next.marker);
  await advanceOwner(a, first.dueAt, (read) => assert.deepEqual(read(a.web, 'visit'), []));
  await advanceOwner(a, next.dueAt, async (read, ctx, audience) => {
    const { actOnAlert } = await import('../src/server/inbox.ts');
    const [item] = read(ios, 'visit');
    assert.ok(item);
    assert.equal(item.marker, next.marker);
    assert.deepEqual(read(pixel, 'visit'), [item]);
    const opened = actOnAlert(
      ctx,
      audience(a.web),
      item.id,
      { action: 'open', revision: item.revision },
      {
        clientEventId: randomUUID(),
        origin: 'web',
        timeZone: 'UTC',
        occurredAt: ctx.now.toISOString(),
      },
    );
    assert.deepEqual(opened.destination, { kind: 'visit', id: move.id, version: move.revision });
    assert.ok(!JSON.stringify(item).includes(plan.title));
  });
  await advanceOwner(a, move.startsAt, (read) => assert.deepEqual(read(ios, 'visit'), []));
  success(await edit(move, { cancel: true }, ios));
  assert.equal((await resolve(a.web, next)).status, 409);
  assert.deepEqual(await family(pixel, 'visit'), []);
});

test('care expiry follows the controlling phone across pause, extension, handoff, resume and completion', async (t) => {
  const { a, phones, state } = await pushHarness(t);
  const ios = phones.ios.client,
    pixel = phones.android.client;
  const session = async (client, body) => success(await client.captured('relief/sessions', body));
  let result = await session(ios, { action: 'start', activity_id: 'slow-breath' });
  const id = result.timer.id;
  const transition = async (client, action) => {
    result = await session(client, { action, id, revision: result.timer.revision });
  };
  const due = async (client) =>
    (await state(client)).reminderSchedule.items.find((i) => i.kind === 'care_timer');
  const first = await due(ios);
  assert.ok(first);
  assert.equal(await due(pixel), undefined);
  await transition(ios, 'pause');
  assert.equal(await due(ios), undefined);
  await transition(ios, 'extend');
  await transition(pixel, 'handoff');
  await transition(pixel, 'resume');
  const next = await due(pixel);
  assert.ok(Date.parse(next.dueAt) > Date.parse(first.dueAt));
  assert.notEqual(next.marker, first.marker);
  assert.equal(await due(ios), undefined);
  await advanceOwner(a, first.dueAt, (read) => assert.deepEqual(read(pixel, 'care'), []));
  await advanceOwner(a, next.dueAt, async (read, scope, audience) => {
    const { actOnAlert } = await import('../src/server/inbox.ts');
    assert.deepEqual(read(ios, 'care'), []);
    assert.deepEqual(read(a.web, 'care'), []);
    const [item] = read(pixel, 'care');
    assert.ok(item);
    assert.equal(item.marker, next.marker);
    const opened = actOnAlert(
      scope,
      audience(pixel),
      item.id,
      { action: 'open', revision: item.revision },
      {
        clientEventId: randomUUID(),
        origin: 'android',
        timeZone: 'UTC',
        occurredAt: scope.now.toISOString(),
      },
    );
    assert.deepEqual(opened.destination, { kind: 'care', id, version: result.timer.revision });
  });
  await transition(pixel, 'complete');
  await advanceOwner(a, next.dueAt, (read) => assert.deepEqual(read(pixel, 'care'), []));
});

test('revocation blocks an outstanding tap and closure leaves only a separately verified receipt', async (t) => {
  const { a, s, phones } = await pushHarness(t);
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
    if (id === s.fields.session) s.fields.active = false;
  };
  const { verifiedClient } = await import('./route-harness.mjs');
  const { ios, android } = phones;
  const [first] = await family(ios.client, 'access');
  assert.ok(first);
  const approval = await s.elevated(a, a.web, 'revoke', ios.client.id);
  success(
    await a.web.send('devices/' + ios.client.id, { method: 'DELETE', headers: approval.headers }),
  );
  assert.equal((await resolve(ios.client, first)).status, 401);
  assert.equal((await choose(ios.client, first, 'open')).status, 401);
  const [latest] = await family(android.client, 'access');
  assert.ok(latest.revision > first.revision && latest.id === first.id);
  assert.deepEqual(success(await choose(android.client, latest, 'open')).destination, {
    kind: 'devices',
  });
  const log = success(await a.web.captured('logs', { pain_level: 3 }));
  const choice = { type: 'entry', id: log.log.id, revision: 1, cleanup: false };
  const remove = await s.elevated(a, a.web, 'remove', randomUUID(), choice);
  const result = success(
    await a.web.send('history/log/' + choice.id, {
      method: 'DELETE',
      body: { confirm: true, cleanup: false },
      headers: { ...remove.headers, 'if-match': '"1"' },
    }),
  );
  const item = (await family(android.client, 'access')).find(
    (i) => i.actionLabel === 'Verify receipt',
  );
  assert.ok(item);
  const { destination } = success(await choose(a.web, item, 'open'));
  assert.deepEqual(destination, { kind: 'removal', id: result.removal.id });
  const hidden = await a.web.send('removals/' + destination.id);
  assert.equal(hidden.status, 404);
  assert.ok(!JSON.stringify(hidden.body).includes(destination.id));
  const proof = await s.elevated(a, a.web, 'receipt', destination.id);
  assert.deepEqual(
    success(await a.web.send('removals/' + destination.id, { headers: proof.headers })),
    result.removal,
  );
  const close = await s.elevated(a, a.web, 'closure', randomUUID(), {
    type: 'closure',
    cleanup: false,
  });
  const receipt = success(
    await a.web.send('account/closure', {
      body: { operationId: close.operation, cleanup: false, confirm: true },
      headers: close.headers,
    }),
  );
  assert.equal(receipt.active, 'removed');
  for (const client of [a.web, android.client]) {
    assert.equal((await client.send('inbox')).status, 401);
    assert.equal((await resolve(client, latest)).status, 401);
  }
  const hiddenClosure = await s.perform('/api/removals/' + receipt.id);
  assert.equal(hiddenClosure.status, 404);
  assert.ok(!JSON.stringify(hiddenClosure.body).includes(receipt.id));
  const read = await verifiedClient(s, 'ios', 'receipt', a.user, receipt.id);
  assert.deepEqual(
    success(
      await s.perform('/api/removals/' + receipt.id, { client: 'ios', headers: read.headers }),
    ),
    receipt,
  );
  const erased = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    for (const table of ['inbox_items', 'inbox_actions', 'inbox_preferences'])
      assert.equal(erased.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
  } finally {
    erased.close();
  }
});

test('pregnancy withdraws an already due period alert from the other devices, even after a pause and a return to cycles', async (t) => {
  const { a, phones, change, state } = await pushHarness(t);
  await change({ timezone: localAfternoon() });
  const day = (await state()).date;
  const phone = phones.ios.client;
  const android = phones.android.client;
  success(
    await a.web.captured('periods', { start_date: addDays(day, -26), flow_intensity: 'light' }),
  );
  const [alert] = await family(phone, 'period');
  assert.ok(alert);
  assert.equal(success(await choose(android, alert, 'open')).destination.kind, 'calendar');
  let next = success(await a.web.captured('pregnancies', { reminders: true }));
  const checkWithdrawn = async () => {
    assert.deepEqual(await family(phone, 'period'), []);
    assert.equal((await resolve(android, alert)).status, 409);
    assert.equal((await choose(phone, alert, 'open')).status, 409);
    assert.equal(
      (await state()).reminderSchedule.items.some((item) => item.kind === 'period_upcoming'),
      false,
    );
  };
  await checkWithdrawn();
  for (const action of ['pause', 'end', 'cycle']) {
    next = success(
      await revise(
        a.web,
        'pregnancies/' + next.episode.id,
        next.episode.revision,
        action === 'cycle' ? { action, reminders: true } : { action },
      ),
    );
    await checkWithdrawn();
  }
  assert.equal(next.cycleEnabled, true);
  assert.equal(next.cycle, null);
});
