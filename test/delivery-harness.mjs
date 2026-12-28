import { randomBytes, randomUUID, createECDH } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { privateServices } from './route-harness.mjs';
import { DeviceAccess } from '../src/managed/authorization.ts';
import { Dispatcher } from '../src/push/dispatch.ts';

export function webRegistration() {
  const client = createECDH('prime256v1');
  return {
    channel: 'web-push',
    endpoint: 'https://fcm.googleapis.com/fcm/send/' + randomUUID(),
    p256dh: client.generateKeys().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
}
export const apple = () => ({ channel: 'apns', token: randomBytes(32).toString('hex') });
export const android = () => ({ channel: 'fcm', fid: randomBytes(16).toString('base64url') });
export function deliveryApi(client) {
  const path = 'devices/' + client.id + '/delivery';
  const read = () => client.send(path);
  const enable = (registration, version = 0) =>
    client.send(path, { method: 'PUT', body: { registration, version } });
  const observed = (reference, event = 'observed') =>
    client.send(path, { body: { reference, event } });
  const disable = (version = 1) => client.send(path, { method: 'DELETE', body: { version } });
  return { read, enable, disable, observed, client, path };
}
export function success(res) {
  assert.equal(res.status, 200, res.body?.error);
  return res.body;
}

export async function pushHarness(t) {
  const s = await privateServices(t),
    a = await s.account();
  const { config, ledger, attempts, provider, db } = s;
  const key = (config.pushKey = randomBytes(32));
  const actions = {
    requests: [],
    async guard() {},
    async respond() {
      return { outcome: 'accepted' };
    },
  };
  const providers = ['web-push', 'fcm', 'apns'].map((channel) => ({
    channel,
    applicationKey: channel === 'web-push' ? webRegistration().p256dh : undefined,
    async prepare(address) {
      assert.equal(address.channel, channel);
      await actions.guard(address);
      return async (notice, permit) => {
        permit();
        actions.requests.push({ channel, address, notice });
        return actions.respond(address, notice);
      };
    },
  }));
  const worker = new Dispatcher(
    new DeviceAccess(ledger, attempts, provider, config.routes),
    key,
    providers,
  );
  t.after(() => worker.close());
  success(
    await a.web.captured(
      'profile/setup',
      { goal: 'cycle', declineSharing: true },
      randomUUID(),
      'PUT',
    ),
  );
  const change = async (body) => success(await a.web.send('profile', { method: 'PATCH', body }));
  await change({ timezone: 'UTC', quiet_hours_start: '00:00', quiet_hours_end: '00:00' });
  const drain = async () => {
    for (let i = 0; i < 24; i++) if (!(await worker.work())) return;
    assert.fail('Worker never idle');
  };
  const state = async (c = a.web) => success(await c.send('state'));
  const schedule = async (ahead = 1200) => {
    const due = Date.now() + ahead;
    const { log } = success(
      await a.web.captured('logs', {
        pain_level: 7,
        occurredAt: new Date(due - 7200000).toISOString(),
      }),
    );
    const plan = (await state()).reminderSchedule;
    const item = plan.items.find((r) => r.id.endsWith(log.id));
    assert.ok(item);
    assert.equal(Date.parse(item.dueAt), due);
    return { plan, item, due, log, arrive: () => wait(Math.max(0, due - Date.now() + 1)) };
  };
  const phones = {
    ios: deliveryApi(a.client('ios')),
    android: deliveryApi(a.client('android')),
    browser: deliveryApi(a.client('web')),
  };
  const receipt = (phone, marker) =>
    db
      .prepare('SELECT * FROM delivery_receipts WHERE device=? AND marker=?')
      .get(phone.client.id, marker);
  return { worker, s, a, db, actions, phones, drain, schedule, receipt, state, change };
}
