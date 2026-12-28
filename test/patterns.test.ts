import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { accessFixture } from './access-fixture.js';
import { reminder } from './fixtures.js';

const result = z.object({
  items: z.array(z.object({ id: z.string(), revision: z.string(), pinned: z.boolean() })),
});
it('invalidates the exact pending review on correction, dismissal or memory withdrawal without dropping local history', async () => {
  const app = await accessFixture();
  const client = await app.client().pair();
  const db = openDatabase(join(app.directory, 'spaces', client.scope + '.db'));
  const store = repositories(db);
  try {
    const one = z
      .object({ log: z.object({ id: z.string() }) })
      .parse(await client.request('logs', { symptoms: ['cramps'] }));
    await client.request('logs', { symptoms: ['cramps'] });
    await client.request('consents/memory', { version: 1, granted: true }, 200, 'PUT');
    const read = async () => result.parse(await client.request('patterns')).items[0]!;
    const choose = async (action: 'pin' | 'dismiss' | 'restore') => {
      const item = await read();
      const key = randomUUID();
      await client.request(
        'patterns/' + item.id,
        {
          action,
          clientEventId: key,
          timeZone: 'UTC',
          origin: 'web',
          occurredAt: app.clock().toISOString(),
        },
        200,
        'PATCH',
        { 'idempotency-key': key, 'if-match': '"' + item.revision + '"' },
      );
    };
    const notice = async () => {
      await choose('pin');
      const id = z
        .string()
        .parse(
          db.prepare("SELECT review_id FROM pattern_choices WHERE decision='pin'").get()?.review_id,
        );
      store.reminders.create({
        ...reminder,
        id,
        kind: 'gentle_checkin',
        profile_id: 'owner',
        due_at: '2026-12-29T13:00:00.000Z',
      });
      return id;
    };
    const before = await notice();
    await client.request('consents/memory', { version: 1, granted: false }, 200, 'PUT');
    expect(store.reminders.get(before)?.status).toBe('acknowledged');
    expect((await read()).pinned).toBe(true);
    const dismissed = await notice();
    await choose('dismiss');
    expect(store.reminders.get(dismissed)?.status).toBe('acknowledged');
    expect(result.parse(await client.request('patterns')).items).toHaveLength(0);
    await client
      .request('patterns')
      .then((value) => expect(value).toMatchObject({ dismissed: [{ dismissed: true }] }));
    const item = z
      .object({ dismissed: z.array(z.object({ id: z.string(), revision: z.string() })) })
      .parse(await client.request('patterns')).dismissed[0]!;
    const id = randomUUID();
    await client.request(
      'patterns/' + item.id,
      {
        action: 'restore',
        clientEventId: id,
        timeZone: 'UTC',
        origin: 'web',
        occurredAt: app.clock().toISOString(),
      },
      200,
      'PATCH',
      { 'idempotency-key': id, 'if-match': '"' + item.revision + '"' },
    );
    const changed = await notice();
    await client.request('history/log/' + one.log.id, { symptoms: ['fatigue'] }, 200, 'PATCH', {
      'if-match': '"1"',
    });
    expect(store.reminders.get(changed)?.status).toBe('acknowledged');
    expect(store.logs.list({ profile_id: 'owner' })).toHaveLength(2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pattern_sources').get()?.n).toBe(0);
  } finally {
    db.close();
    await app.close();
  }
});
