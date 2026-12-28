import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { DraftFile } from '../www/src/native/queue.ts';
import { recordWindow, permitted } from '../www/src/native/offline.ts';
import { localTime } from '../src/domain/dates.ts';
import { success } from './delivery-harness.mjs';

test('offline permission requires explicit approval for a current installed session and never outlives it', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const ios = a.client('ios'),
    android = a.client('android');
  const read = async (d) => success(await d.send('session'));
  assert.equal((await read(ios)).offline, undefined);
  s.config.HERSPACE_OFFLINE_MINUTES = 720;
  assert.equal((await read(a.web)).offline, undefined);
  for (const client of [ios, android]) {
    const session = await read(client);
    assert.equal(session.offline.minutes, 720);
    assert.equal(session.offline.until, session.expiresAt);
    assert.ok(Date.parse(session.offline.checkedAt) < Date.parse(session.offline.until));
  }
  s.config.HERSPACE_OFFLINE_MINUTES = 1;
  const policy = (await read(ios)).offline;
  assert.equal(Date.parse(policy.until) - Date.parse(policy.checkedAt), 60000);
  assert.equal((await ios.send('session/logout', { body: {} })).status, 200);
  assert.equal((await read(ios)).offline, undefined);
  assert.equal((await read(android)).offline.minutes, 1);
  delete s.config.HERSPACE_OFFLINE_MINUTES;
  assert.equal((await read(android)).offline, undefined);
});

for (const channel of ['ios', 'android'])
  test(
    'lost acknowledgments survive an ' +
      channel +
      ' queue migration and service restart without changing the recorded day or identity',
    async (t) => {
      const s = await privateServices(t);
      s.config.HERSPACE_OFFLINE_MINUTES = 60;
      const a = await s.account(),
        client = a.client(channel);
      success(
        await a.web.captured(
          'profile/setup',
          { goal: 'pregnancy', declineSharing: true },
          randomUUID(),
          'PUT',
        ),
      );
      const state = success(await client.send('state'));
      assert.ok(state.episodeId);
      const session = success(await client.send('session'));
      const target = { scope: session.scope, endpoint: s.config.HERSPACE_ACCESS_ORIGIN };
      const pair = {
        ...target,
        deviceId: session.deviceId,
        expiresAt: session.expiresAt,
        platform: channel,
      };
      const guard = {
        build: '2',
        elapsedMs: 130413,
        active: true,
        available: true,
        verified: true,
        locked: false,
      };
      const policy = recordWindow(pair, session.offline, guard, state, Date.now());
      assert.ok(policy);
      const id = randomUUID();
      const occurredAt = new Date().toISOString(),
        timeZone = channel === 'ios' ? 'Pacific/Honolulu' : 'Pacific/Kiritimati';
      const event = {
        clientEventId: id,
        occurredAt,
        origin: channel,
        episodeId: state.episodeId,
        timeZone,
        payload: { fetal_kicks: 1 },
      };
      let contents = JSON.stringify({ ...target, items: [event], version: 1 });
      const local = {
        drafts: async () => ({ value: contents }),
        saveDrafts: async (args) => {
          contents = args.value;
        },
      };
      const previous = contents;
      const queue = await new DraftFile(local).open(pair, channel);
      assert.notEqual(contents, previous);
      await queue.configure(policy);
      assert.ok(permitted(queue.read().book, pair, guard, Date.now(), state));
      let lost = true;
      const replies = [];
      const service = {
        verify: async () => {
          const status = success(await client.send('session'));
          assert.equal(status.deviceId, pair.deviceId);
          return { scope: status.scope, endpoint: target.endpoint };
        },
        send: async (body) => {
          const reply = success(
            await client.send('logs', { body, headers: { 'idempotency-key': body.clientEventId } }),
          );
          assert.equal(reply.origin, channel);
          assert.equal(reply.timeZone, timeZone);
          assert.equal(reply.receipt.revision, 1);
          replies.push(reply.receipt);
          if (lost) throw new TypeError('Disconnected');
          return reply;
        },
        accepted: () => {},
      };
      await queue.sync(service);
      assert.equal(queue.read().status, 'offline');
      assert.equal(JSON.parse(contents).items.length, 1);
      queue.close();
      await a.service.stop();
      await a.service.start();
      const updated = await new DraftFile(local).open(target, channel);
      assert.equal(
        permitted(updated.read().book, pair, { ...guard, build: '3' }, Date.now(), state),
        false,
      );
      assert.equal(updated.read().book.items[0].clientEventId, id);
      lost = false;
      await updated.sync(service);
      assert.equal(updated.read().book.items.length, 0);
      assert.equal(JSON.parse(contents).items.length, 0);
      assert.deepEqual(
        replies.map((v) => v.replayed),
        [false, true],
      );
      assert.equal(replies[0].entryId, replies[1].entryId);
      const entries = success(await a.web.send('history?kind=movement')).items;
      assert.equal(entries.length, 1);
      const [movement] = entries;
      assert.equal(movement.occurredAt, occurredAt);
      assert.equal(movement.timeZone, timeZone);
      assert.equal(movement.localDate, localTime(new Date(occurredAt), timeZone).date);
      assert.equal(movement.origin, channel);
      assert.equal(movement.episodeId, state.episodeId);
      const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
      try {
        assert.equal(
          db.prepare('SELECT count(*) AS total FROM write_receipts WHERE event_id=?').get(id).total,
          1,
        );
      } finally {
        db.close();
      }
    },
  );
