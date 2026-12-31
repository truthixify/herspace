import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { rolesFor, withPartners, qualify } from './partner-harness.mjs';
import { privateServices } from './route-harness.mjs';
import { indexed } from './index-library.mjs';

export async function untilValue(check) {
  const due = performance.now() + 5000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (performance.now() > due) throw new Error('Missing durable state.');
    await delay(15);
  }
}
export async function attachIndex(
  t,
  s,
  a,
  kind = 'documents',
  directory = dirname(a.service.env.HERSPACE_DB_PATH),
) {
  const role = rolesFor(s).find((r) => r.role === 'pinecone');
  role.kind = kind;
  const p = await withPartners(s, a, [role]);
  const namespace = 'user:' + a.row.environment;
  const file = join(directory, 'isolated-index');
  const path = a.service.env.HERSPACE_DB_PATH;
  const db = new DatabaseSync(path);
  db.prepare('ATTACH DATABASE ? AS rights').run(path + '.rights');
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const calls = (op) => p.requests().filter((r) => r.path.endsWith('/' + op));
  const origin = '/v1/gateway/pinecone/' + role.connection + '/indexes/' + role.index;
  const route =
    origin + (kind === 'documents' ? '/namespaces/' + namespace + '/documents' : '/vectors');
  const plan = (changes = {}, overrides = {}) =>
    p.write(p.roles, { testIndex: { file, kind, ...changes }, ...overrides });
  plan();
  const permit = async (enabled = true) => {
    const selection = (await p.decisions()).find((c) => c.purpose === 'memory');
    const result = await p.decide(selection, enabled);
    assert.equal(result.status, 200, result.body.error);
  };
  const inspect = (id) =>
    db
      .prepare('SELECT * FROM provider_jobs WHERE source_id=? ORDER BY revision DESC LIMIT 1')
      .get(id);
  const copy = (id) =>
    db
      .prepare('SELECT * FROM memory_copies WHERE source_id=? ORDER BY revision DESC LIMIT 1')
      .get(id);
  const wait = (id, status = 'complete') =>
    untilValue(() => {
      const job = inspect(id);
      return job?.status === status && job;
    });
  const proceed = () => writeFileSync(path + '.proceed', '', { mode: 0o600 });
  const state = async () => {
    const result = await a.web.send('state');
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const log = async (values, client = a.web) => {
    const response = await client.captured('logs', values);
    assert.equal(response.status, 200, response.body.error);
    return response.body;
  };
  const outcome = async ({
    before = 7,
    after = 3,
    helped = 1,
    notes = 'A private note',
    same,
    activity = 'slow-breath',
  } = {}) => {
    const begin = await a.web.captured('relief/sessions', {
      action: 'start',
      activity_id: activity,
      pain_before: before,
    });
    assert.equal(begin.status, 200, begin.body.error);
    const id = begin.body.session.id;
    if (same) {
      db.exec('BEGIN IMMEDIATE;PRAGMA defer_foreign_keys=ON');
      for (const [table, field] of [
        ['relief_sessions', 'id'],
        ['care_timers', 'session_id'],
        ['entry_sources', 'source_id'],
        ['write_receipts', 'source_id'],
      ])
        assert.equal(
          db.prepare('UPDATE ' + table + ' SET ' + field + '=? WHERE ' + field + '=?').run(same, id)
            .changes,
          1,
        );
      db.exec('COMMIT');
    }
    const payload = {
      action: 'complete',
      id: same ?? id,
      revision: 1,
      pain_after: after,
      helped,
      notes,
      occurredAt: new Date().toISOString(),
    };
    const event = randomUUID();
    const submit = () => a.web.captured('relief/sessions', payload, event);
    const end = await submit();
    assert.equal(end.status, 200, end.body.error);
    return { id: payload.id, body: end.body, submit };
  };
  const approve = async () => {
    const setup = await a.web.captured(
      'profile/setup',
      { goal: 'cycle', declineSharing: true },
      randomUUID(),
      'PUT',
    );
    assert.equal(setup.status, 200, setup.body.error);
    await permit();
  };
  const due = async (id) => {
    db.prepare(
      "UPDATE provider_jobs SET next_at=NULL,lease_until=NULL WHERE source_id=? AND status IN ('sending','retry','uncertain')",
    ).run(id);
    await state();
  };
  return {
    s,
    a,
    p,
    db,
    file,
    namespace,
    origin,
    route,
    plan,
    permit,
    state,
    approve,
    log,
    outcome,
    inspect,
    copy,
    wait,
    proceed,
    due,
    calls,
    records: () => indexed(file),
  };
}
export async function indexAccount(t, kind = 'documents', count = 1) {
  const s = await privateServices(t);
  const accounts = [];
  const owners = [];
  for (let i = 0; i < count; i++) owners.push(await s.account());
  // Test hooks close services in registration order. Keep the shared store with the last writer to shut down.
  const directory = dirname(owners.at(-1).service.env.HERSPACE_DB_PATH);
  for (const a of owners) accounts.push(await attachIndex(t, s, a, kind, directory));
  assert.equal(
    (
      await qualify(
        s,
        accounts.map((v) => v.p.settings),
      )
    ).issues,
    0,
  );
  for (const account of accounts) await account.approve();
  return accounts;
}
