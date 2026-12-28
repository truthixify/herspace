import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';

function success(reply) {
  assert.equal(reply.status, 200);
  return reply.body;
}

test('a correction survives lost acknowledgements and restart, compares stale revisions, and keeps the original local day and owner', async (t) => {
  const s = await privateServices(t);
  const a = await s.account(),
    other = await s.account();
  const ios = a.client('ios'),
    android = a.client('android');
  for (const user of [a, other])
    success(
      await user.web.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      ),
    );
  const time = new Date(Date.now() - 2 * 86400000);
  time.setUTCHours(0, 5, 0, 0);
  const instant = time.toISOString();
  const day = new Date(time.getTime() - 10 * 3600000).toISOString().slice(0, 10);
  const created = success(
    await ios.captured('logs', {
      occurredAt: instant,
      timeZone: 'Pacific/Honolulu',
      pain_level: 1,
    }),
  );
  const id = created.log.id;
  const path = 'history/log/' + id;
  const first = randomUUID(),
    second = randomUUID();
  const patch = (on, revision, key, body) =>
    on.send(path, {
      method: 'PATCH',
      headers: { 'If-Match': '"' + revision + '"', 'Idempotency-Key': key },
      body,
    });
  const change = { pain_level: 2, energy_level: 4 };
  const committed = success(await patch(a.web, 1, first, change));
  assert.equal(committed.receipt.replayed, false);
  assert.equal(committed.receipt.clientEventId, first);
  assert.equal(committed.receipt.entryId, id);
  assert.equal(committed.receipt.revision, 2);
  assert.equal((await patch(other.web, 1, first, change)).status, 404);
  assert.equal((await patch(android, 1, 'bad', change)).status, 422);
  await a.service.stop();
  await a.service.start();
  for (const peer of [a.web, ios]) {
    const retry = success(await patch(peer, 1, first, { energy_level: 4, pain_level: 2 }));
    assert.deepEqual(retry.receipt, { ...committed.receipt, replayed: true });
    assert.equal(retry.item.revision, 2);
    assert.equal(retry.item.origin, 'ios');
    assert.equal(retry.item.timeZone, 'Pacific/Honolulu');
    assert.equal(retry.item.localDate, day);
    assert.equal(retry.item.occurredAt, instant);
  }
  assert.equal((await patch(a.web, 1, first, { pain_level: 5 })).status, 409);
  assert.equal((await patch(ios, 2, first, change)).status, 409);
  assert.equal((await patch(android, 1, second, { pain_level: 4 })).status, 412);
  const saved = success(await android.send(path));
  assert.equal(saved.value.pain_level, 2);
  assert.equal(saved.value.energy_level, 4);
  const merged = success(await patch(android, saved.revision, second, { pain_level: 4 }));
  assert.equal(merged.item.revision, 3);
  assert.equal(merged.item.value.pain_level, 4);
  assert.equal(merged.item.value.energy_level, 4);
  assert.equal((await patch(a.web, 1, first, change)).status, 412);
  for (const device of [a.web, ios, android]) {
    const rows = success(await device.send('history?on=' + day + '&kind=log'));
    assert.equal(rows.items.length, 1);
    const [row] = rows.items;
    assert.equal(row.id, id);
    assert.equal(row.revision, 3);
    assert.equal(row.occurredAt, instant);
    assert.equal(row.timeZone, 'Pacific/Honolulu');
    assert.equal(row.localDate, day);
    assert.equal(row.value.energy_level, 4);
    assert.equal(row.value.pain_level, 4);
  }
  const store = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => store.close());
  const versions = store
    .prepare('SELECT revision FROM entry_versions WHERE source_id=? ORDER BY revision')
    .all(id);
  assert.deepEqual(
    versions.map((v) => v.revision),
    [1, 2],
  );
  const accepted = store
    .prepare(
      "SELECT source_revision FROM write_receipts WHERE source_id=? AND operation='correction' ORDER BY source_revision",
    )
    .all(id);
  assert.deepEqual(
    accepted.map((v) => v.source_revision),
    [2, 3],
  );
});
