import { randomUUID } from 'node:crypto';
import { it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import { accessFixture, type Fixture, type Client } from './access-fixture.js';

let app: Fixture;
afterEach(async () => {
  await app.close();
});
async function enroll() {
  app = await accessFixture();
  return app.client().pair();
}
function configure(client: Client, data: object, key: string = randomUUID(), status = 200) {
  return client.request(
    'profile/setup',
    {
      timeZone: 'Africa/Lagos',
      clientEventId: key,
      occurredAt: app.clock().toISOString(),
      ...data,
    },
    status,
    'PUT',
    { 'idempotency-key': key },
  );
}

it('allows an empty start and private check-in with no dates or provider grants', async () => {
  const client = await enroll();
  expect(await client.request('state')).toMatchObject({
    setup: null,
    cycle: null,
    pregnancy: null,
  });
  const id = randomUUID();
  expect(await configure(client, {}, id)).toMatchObject({
    setup: { goal: null },
    profile: { timezone: 'Africa/Lagos' },
    cycle: null,
    pregnancy: null,
    receipt: { replayed: false },
  });
  const { consents } = z
    .object({ consents: z.array(z.object({ granted: z.boolean() })) })
    .parse(await client.request('consents'));
  expect(consents.length).toBeGreaterThan(4);
  expect(consents.every((c) => !c.granted)).toBe(true);
  expect(await client.request('logs', { mood: 'calm' })).toMatchObject({ memorySynced: false });
  await app.restart();
  expect(await configure(client, {}, id)).toMatchObject({ receipt: { replayed: true } });
  const reconnected = await app.client().pair('Another device', 'iris', true);
  await reconnected.verify('june');
  await reconnected.request('account/status', undefined, 409);
  await reconnected.request('account/start', {}, 409);
  await reconnected.verify('iris');
  expect(await reconnected.request('account/status')).toMatchObject({ status: 'ready' });
  expect(await reconnected.request('state')).toMatchObject({
    setup: { goal: null },
    todayLog: { mood: 'calm' },
    cycle: null,
  });
  await configure(reconnected, { displayName: 'Changed' }, randomUUID(), 409);
  await reconnected.request('events', undefined, 401, 'GET', { 'x-herspace-device': client.id });
  await reconnected.request('state', undefined, 401, 'GET', { 'x-herspace-device': client.id });
});
it('records a reported period exactly once and keeps unknown dates empty', async () => {
  const client = await enroll();
  const key = randomUUID();
  const body = { displayName: 'Rae', goal: 'cycle', period: { date: '2026-12-27', flow: 'light' } };
  expect(await configure(client, body, key)).toMatchObject({
    profile: { display_name: 'Rae' },
    cycle: { cycleDay: 2 },
    setup: { goal: 'cycle' },
  });
  await configure(client, body, key);
  await configure(client, { ...body, displayName: 'Nora' }, key, 409);
  const history = z
    .object({ items: z.array(z.object({ id: z.uuid(), kind: z.string(), origin: z.string() })) })
    .parse(await client.request('history'));
  expect(history.items).toMatchObject([{ kind: 'period', origin: 'web' }]);
  await client.request('history/period/' + history.items[0]!.id, { confirm: true }, 200, 'DELETE', {
    'if-match': '1',
  });
  await configure(client, body, key, 409);
  expect(await client.request('state')).toMatchObject({ cycle: null });
});
it('keeps setup atomic and optional pregnancy dates separate from cycle history', async () => {
  const client = await enroll();
  for (const body of [
    { goal: 'cycle', period: { date: '2026-12-30', flow: 'heavy' } },
    { goal: 'wellbeing', dueDate: '2027-01-18' },
    { goal: 'pregnancy', lmpDate: '2026-12-31' },
  ]) {
    await configure(client, { ...body, displayName: 'Unsaved' }, randomUUID(), 422);
    expect(await client.request('state')).toMatchObject({
      setup: null,
      pregnancy: null,
      episodeId: null,
      profile: { display_name: 'Friend' },
    });
  }
  const key = randomUUID();
  const body = { goal: 'pregnancy' };
  const created = await configure(client, body, key);
  expect(created).toMatchObject({
    trackingStatus: 'undated',
    pregnancy: null,
    episode: { reminders: 0, prenatal: 0 },
  });
  expect(await configure(client, body, key)).toMatchObject({
    episodeId: z.object({ episodeId: z.uuid() }).parse(created).episodeId,
    receipt: { replayed: true },
  });
  expect(await client.request('history')).toMatchObject({
    episodes: [{ status: 'active' }],
    items: [],
  });
  const second = await app.client().pair('Second', 'june');
  expect(await configure(second, { goal: 'pregnancy', dueDate: '2027-03-02' })).toMatchObject({
    trackingStatus: 'active',
    pregnancy: { estimatedDueDate: '2027-03-02' },
    episode: { reminders: 0, prenatal: 0 },
  });
});
