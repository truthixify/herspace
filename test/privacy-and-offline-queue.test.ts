import { completeLogReceipt, confirmedLog, confirmedPeriod } from '../www/src/logReceipt.js';
import { requiresAttention } from '../www/src/native/attention.js';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { accessFixture, type Fixture } from './access-fixture.js';
import {
  DraftFile,
  localSafety,
  type Draft,
  type DraftQueue,
  type Storage,
} from '../www/src/native/queue.js';
import { PhoneTransport } from '../www/src/native/runtime.js';

let fixture: Fixture | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await fixture?.close();
  fixture = undefined;
});
class DeviceFile implements Storage {
  value?: string;
  full = false;
  async drafts() {
    return { value: this.value };
  }
  async saveDrafts(input: { value?: string }) {
    if (this.full) throw new Error('No space');
    this.value = input.value;
  }
}
const endpoint = 'https://mobile.example.org';
const target = { scope: randomUUID(), endpoint };
const original = {
  clientEventId: randomUUID(),
  origin: 'ios' as const,
  occurredAt: '2026-12-28T07:59:59.000Z',
  timeZone: 'America/Los_Angeles',
  episodeId: null,
  payload: {
    mood: null,
    energy_level: null,
    sleep_hours: null,
    hydration_glasses: null,
    pain_level: 0,
    free_text: '',
    currentOrRecentPregnancy: true,
    symptoms: ['reduced_fetal_movement'],
    minimumLevel: 'urgent' as const,
  },
};
const step = (episodeId: string) => ({
  ...original,
  episodeId,
  clientEventId: randomUUID(),
  origin: 'android' as const,
  occurredAt: '2026-12-28T08:00:01.000Z',
  payload: { fetal_kicks: 1 as const },
});
const response = (clientEventId: string) => {
  const id = randomUUID();
  return {
    receipt: {
      entryId: id,
      clientEventId,
      receivedAt: new Date().toISOString(),
      revision: 1,
      replayed: false,
    },
    episodeId: original.episodeId,
    timeZone: original.timeZone,
    origin: original.origin,
    log: {
      id,
      created_at: original.occurredAt,
      log_date: '2026-12-27',
      symptoms_json: original.payload.symptoms,
      mood: original.payload.mood,
      energy_level: original.payload.energy_level,
      sleep_hours: original.payload.sleep_hours,
      hydration_glasses: original.payload.hydration_glasses,
      pain_level: original.payload.pain_level,
      free_text: original.payload.free_text,
      fetal_kicks: null,
      cravings: null,
      declined_json: [],
    },
    memoryStatus: 'off',
    safetyLevel: 'urgent',
    safety: localSafety({ ...original, review: false }),
  };
};
it('requires independent evidence of the original urgent action after a lower service reply', async () => {
  const sent = { ...original, ...original.payload };
  const full = response(sent.clientEventId);
  const lowered = { ...full, safetyLevel: 'normal', safety: { ...full.safety, level: 'normal' } };
  const row = {
    kind: 'log',
    revision: 1,
    id: full.log.id,
    localDate: full.log.log_date,
    occurredAt: sent.occurredAt,
    receivedAt: full.receipt.receivedAt,
    episodeId: sent.episodeId,
    origin: sent.origin,
    timeZone: sent.timeZone,
    value: full.log,
    urgentReceipt: { clientEventId: sent.clientEventId, memoryStatus: 'off', action: 'maternity' },
  };
  const read = vi.fn(async () => row);
  const restored = await completeLogReceipt(lowered, sent, read);
  expect(read).toHaveBeenCalledWith('history/log/' + full.log.id + '?urgentReceipt=1');
  expect(confirmedLog(restored, original, sent)?.safety).toMatchObject({
    level: 'urgent',
    guidance: 'maternity',
    addToVisitBrief: false,
  });
  for (const change of [
    { id: randomUUID() },
    { kind: 'movement' },
    { revision: 2 },
    { episodeId: randomUUID() },
    { origin: 'web' },
    { timeZone: 'UTC' },
    { receivedAt: '2020-01-01T00:00:00Z' },
    { value: { ...full.log, free_text: 'changed' } },
    { value: { ...full.log, symptoms_json: [] } },
    { urgentReceipt: undefined },
    { urgentReceipt: { ...row.urgentReceipt, action: 'missing' } },
    { urgentReceipt: { ...row.urgentReceipt, clientEventId: randomUUID() } },
    { urgentReceipt: { ...row.urgentReceipt, memoryStatus: 'pending' } },
  ]) {
    const result = await completeLogReceipt(lowered, sent, async () => ({ ...row, ...change }));
    expect(confirmedLog(result, original, sent)).toBeUndefined();
  }
  const lost = await completeLogReceipt(lowered, sent, async () => undefined);
  expect(confirmedLog(lost, original, sent)).toBeUndefined();
  await expect(
    completeLogReceipt(lowered, sent, async () => {
      throw new TypeError('Disconnected');
    }),
  ).rejects.toThrow(/Disconnected/);
  const inconsistent = { ...lowered, memoryStatus: 'sending' };
  expect(await completeLogReceipt(inconsistent, sent, read)).toBe(inconsistent);
  expect(read).toHaveBeenCalledTimes(1);
});

it('reconciles an older receipt only against the matching stored capture and source revision', async () => {
  const full = response(original.clientEventId);
  const { origin, timeZone, ...legacy } = full;
  const row = {
    id: legacy.log.id,
    kind: 'log',
    revision: 1,
    origin,
    timeZone,
    localDate: legacy.log.log_date,
    occurredAt: original.occurredAt,
    receivedAt: legacy.receipt.receivedAt,
    episodeId: null,
  };
  const read = vi.fn(async () => row);
  expect(await completeLogReceipt(full, original, read)).toBe(full);
  for (const invalid of [
    { ...legacy, origin },
    { ...legacy, timeZone },
    { ...legacy, receipt: { ...legacy.receipt, clientEventId: randomUUID() } },
    { ...legacy, receipt: { ...legacy.receipt, revision: 2 } },
    { ...legacy, log: { ...legacy.log, id: randomUUID() } },
    {
      ...legacy,
      log: { ...legacy.log, id: '../state' },
      receipt: { ...legacy.receipt, entryId: '../state' },
    },
  ]) {
    expect(
      confirmedLog(await completeLogReceipt(invalid, original, read), original, original.payload),
    ).toBeUndefined();
  }
  expect(read).not.toHaveBeenCalled();
  const value = await completeLogReceipt(legacy, original, read);
  expect(read).toHaveBeenCalledWith('history/log/' + row.id);
  expect(value).toEqual(full);
  expect(confirmedLog(value, original, original.payload)?.safety.level).toBe('urgent');
  for (const changed of [
    { id: randomUUID() },
    { revision: 2 },
    { kind: 'movement' },
    { episodeId: randomUUID() },
    { localDate: '2026-12-28' },
    { occurredAt: '2026-12-28T07:59:59.001Z' },
    { receivedAt: '2025-01-01T00:00:00.000Z' },
    { origin: 'web' },
    { timeZone: 'UTC' },
  ]) {
    const reply = await completeLogReceipt(legacy, original, async () => ({ ...row, ...changed }));
    expect(confirmedLog(reply, original, original.payload)).toBeUndefined();
  }
  const movement = vi.fn(async (path: string) =>
    path.startsWith('history/movement/') ? { ...row, kind: 'movement' } : undefined,
  );
  expect(await completeLogReceipt(legacy, { ...original, fetal_kicks: 1 }, movement)).toEqual(full);
  expect(movement.mock.calls).toEqual([['history/log/' + row.id], ['history/movement/' + row.id]]);
  await expect(
    completeLogReceipt(legacy, original, async () => {
      throw new Error('offline');
    }),
  ).rejects.toThrow('offline');
});

type Sink = Parameters<DraftQueue['sync']>[0];
async function paired() {
  fixture = await accessFixture();
  const client = await fixture.client().pair();
  const { episodeId } = z.object({ episodeId: z.uuid() }).parse(
    await client.request(
      'pregnancies',
      {
        lmpDate: '2026-07-20',
        clientEventId: 'pregnancy-1',
        occurredAt: '2026-12-27T03:00:00.000Z',
        timeZone: 'UTC',
        origin: 'ios',
      },
      200,
      'POST',
      { 'idempotency-key': 'pregnancy-1' },
    ),
  );
  const store = new DeviceFile();
  const file = new DraftFile(store);
  const owner = { endpoint, scope: client.scope };
  const queue = await file.open(owner);
  const sink: Sink = {
    async verify() {
      const session = z.object({ scope: z.uuid() }).parse(await client.request('session'));
      return { endpoint, scope: session.scope };
    },
    async send(body) {
      const reply = await client.raw('logs', body, 'POST', {
        'idempotency-key': body.clientEventId,
      });
      if (!reply.ok) throw Object.assign(new Error(), { status: reply.status });
      return reply.json();
    },
    accepted: vi.fn(),
  };
  return { client, owner, queue, file, store, episodeId, sink, app: fixture };
}
it('preserves event order, original zones and dates across process death and two lost responses per entry', async () => {
  const { client, owner, queue, store, episodeId, sink, app } = await paired();
  const check = { ...original, episodeId };
  const kick = step(episodeId);
  await Promise.all([queue.append(check), queue.append(kick)]);
  expect(queue.read().book.alert).toBe(true);
  const ids: string[] = [];
  const replayed: boolean[] = [];
  const intermittent: Sink = {
    ...sink,
    async send(body, signal) {
      ids.push(body.clientEventId);
      const result = await sink.send(body, signal);
      replayed.push(
        z.object({ receipt: z.object({ replayed: z.boolean() }) }).parse(result).receipt.replayed,
      );
      if (ids.length % 3 !== 0) throw new TypeError('Lost response');
      return result;
    },
  };
  await queue.sync(intermittent);
  expect(queue.read().status).toBe('offline');
  expect(requiresAttention(queue.read())).toBe(false);
  queue.close();
  await app.restart();
  const next = await new DraftFile(store).open(owner);
  expect(next.read().book.items.map((i) => i.clientEventId)).toEqual([
    check.clientEventId,
    kick.clientEventId,
  ]);
  await Promise.all([next.sync(intermittent), next.sync(intermittent)]);
  await next.sync(intermittent);
  await next.sync(intermittent);
  await next.sync(intermittent);
  expect(ids).toEqual([
    check.clientEventId,
    check.clientEventId,
    check.clientEventId,
    kick.clientEventId,
    kick.clientEventId,
    kick.clientEventId,
  ]);
  expect(replayed).toEqual([false, true, true, false, true, true]);
  expect(next.read().book.items).toHaveLength(0);
  expect(sink.accepted).toHaveBeenCalledTimes(2);
  expect(sink.accepted).toHaveBeenCalledWith(expect.objectContaining({ level: 'urgent' }));
  const page = z
    .object({
      items: z.array(
        z.object({
          kind: z.string(),
          occurredAt: z.string(),
          localDate: z.string(),
          timeZone: z.string(),
          episodeId: z.string().nullable(),
        }),
      ),
    })
    .parse(await client.request('history'));
  expect(page.items.filter((i) => i.kind === 'log' || i.kind === 'movement')).toEqual([
    {
      kind: 'movement',
      occurredAt: kick.occurredAt,
      localDate: '2026-12-28',
      timeZone: kick.timeZone,
      episodeId,
    },
    {
      kind: 'log',
      occurredAt: check.occurredAt,
      localDate: '2026-12-27',
      timeZone: check.timeZone,
      episodeId,
    },
  ]);
});

it('stops in order on a closed episode, persists the conflict, and never retargets a movement', async () => {
  const { client, owner, queue, store, episodeId, sink } = await paired();
  const kick = step(episodeId);
  await queue.append(kick);
  await queue.append(original);
  await client.request('pregnancies/' + episodeId, { action: 'end' }, 200, 'PATCH', {
    'if-match': '1',
  });
  await queue.sync(sink);
  expect(queue.read().status).toBe('review');
  expect(requiresAttention(queue.read())).toBe(true);
  expect(queue.read().book.items[0]).toEqual({ ...kick, review: true });
  const next = await new DraftFile(store).open(owner);
  const send = vi.fn(sink.send);
  await next.sync({ ...sink, send });
  expect(send).not.toHaveBeenCalled();
  await expect(next.discard(original.clientEventId)).rejects.toThrow(/Review/);
  await next.discard(kick.clientEventId);
  await next.sync({ ...sink, send });
  expect(send).toHaveBeenCalledTimes(1);
  expect(next.read().book.items).toEqual([]);
  expect(requiresAttention(next.read())).toBe(false);
  expect(await client.request('history?kind=movement')).toMatchObject({ items: [] });
});

it('retains the original queue on a failed migration, corrupt file or unknown version', async () => {
  const store = new DeviceFile();
  const file = new DraftFile(store);
  for (const value of [
    '{',
    JSON.stringify({ version: 50, ...target, items: [] }),
    JSON.stringify({ version: 1, ...target, items: [original, original] }),
  ]) {
    store.value = value;
    await expect(file.open(target)).rejects.toThrow(/kept/);
    expect(store.value).toEqual(value);
  }
  const previous = JSON.stringify({ version: 1, ...target, items: [original] });
  store.value = previous;
  store.full = true;
  await expect(file.open(target)).rejects.toThrow(/space/);
  expect(store.value).toBe(previous);
  store.full = false;
  const queue = await file.open(target);
  expect(queue.read().book).toMatchObject({
    version: 2,
    alert: true,
    items: [{ ...original, review: false }],
  });
  expect(JSON.parse(store.value!)).toEqual(queue.read().book);
});

it('keeps the alert and the last durable copy on a storage failure, bad receipt or full queue', async () => {
  const device = new DeviceFile();
  const queue = await new DraftFile(device).open(target);
  await queue.notice(true);
  const prior = device.value;
  device.full = true;
  await expect(queue.append(original)).rejects.toThrow(/storage/);
  expect(queue.read()).toMatchObject({ status: 'storage', book: { alert: true, items: [] } });
  expect(requiresAttention(queue.read())).toBe(true);
  expect(device.value).toBe(prior);
  device.full = false;
  await queue.append(original);
  const service = {
    verify: async () => target,
    send: async () => response(randomUUID()),
    accepted: vi.fn(),
  };
  await queue.sync(service);
  expect(queue.read().status).toBe('unverified');
  expect(requiresAttention(queue.read())).toBe(true);
  expect(service.accepted).not.toHaveBeenCalled();
  expect(queue.read().book.items).toHaveLength(1);
  device.full = true;
  await queue.sync({ ...service, send: async () => response(original.clientEventId) });
  expect(queue.read().status).toBe('storage');
  expect(queue.read().book.items).toHaveLength(1);
  device.full = false;
  for (let i = 1; i < 100; i++) await queue.append({ ...original, clientEventId: randomUUID() });
  await expect(queue.append(step(randomUUID()))).rejects.toThrow(/100/);
  expect(queue.read().book.items).toHaveLength(100);
  expect(requiresAttention(queue.read())).toBe(true);
});

it('blocks any change in owner or destination, including a late acknowledgement after revocation', async () => {
  const storage = new DeviceFile();
  const file = new DraftFile(storage);
  const queue = await file.open(target);
  await queue.append(original);
  for (const changed of [
    { ...target, endpoint: 'https://elsewhere.example.org' },
    { ...target, scope: randomUUID() },
  ]) {
    const send = vi.fn();
    await queue.sync({ verify: async () => changed, send, accepted: vi.fn() });
    expect(send).not.toHaveBeenCalled();
    await expect(new DraftFile(storage).open(changed)).rejects.toThrow(/another space/);
  }
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const accepted = vi.fn();
  const running = queue.sync({
    verify: async () => target,
    async send(body, signal) {
      started.resolve();
      await finish.promise;
      expect(signal.aborted).toBe(true);
      return response(body.clientEventId);
    },
    accepted,
  });
  await started.promise;
  await file.clear();
  finish.resolve();
  await running;
  expect(accepted).not.toHaveBeenCalled();
  expect(await file.binding()).toBeUndefined();
  await expect(queue.notice(true)).rejects.toThrow(/ended/);
  expect(storage.value).toBeUndefined();
});

it('prevents an unsigned or unrelated payload from entering a clinical draft', async () => {
  const queue = await new DraftFile(new DeviceFile()).open(target);
  const body: Draft['payload'] & { audio: string } = { ...original.payload, audio: 'never-queued' };
  expect(() => queue.append({ ...original, payload: body })).toThrow(/Review/);
  expect(() => queue.append({ ...original, timeZone: 'GMT/fabricated' })).toThrow(/Review/);
  expect(queue.read().book.items).toEqual([]);
});

async function mobile() {
  const app = (fixture = await accessFixture());
  const browser = await app.client().pair();
  const network = globalThis.fetch;
  const previous = 'http://127.0.0.1:8096';
  const preview = vi.fn(async (input: string | URL, options: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(options.headers);
    if (url.origin === endpoint) {
      expect(options.credentials).toBe('omit');
      expect(options.redirect).toBe('error');
      expect([...headers.keys()]).toEqual(['x-herspace-request']);
      expect(url.pathname).toBe('/api/session');
      return Response.json({ authenticated: false, surface: 'managed', synthetic: false });
    }
    expect(url.origin).toBe(previous);
    headers.set('Origin', 'capacitor://localhost');
    headers.set('X-HerSpace-Request', '1');
    return network(browser.base() + url.pathname, { ...options, headers });
  });
  vi.stubGlobal('fetch', (url: URL | string, opts: RequestInit) =>
    new URL(url).origin === browser.base() ? network(url, opts) : preview(url, opts),
  );
  const storage = new DeviceFile();
  const file = new DraftFile(storage);
  let session: string | undefined;
  const bridge = {
    open: async () => ({ session, debug: true, origin: '', approved: endpoint }),
    store: async (args: { session?: string }) => {
      session = args.session;
    },
  };
  const phone = new PhoneTransport('ios', bridge);
  phone.protectedTarget = () => file.binding();
  phone.onForget = (preserve) => (preserve ? file.seal() : file.clear());
  const post = async (path: string, body: object, secret?: string) =>
    phone.send(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { 'X-HerSpace-Verification': secret } : {}),
      },
      body: JSON.stringify(body),
    });
  async function proof(persona = 'iris') {
    return z
      .object({ proof: z.string() })
      .parse(await (await post('identity/preview', { persona })).json()).proof;
  }
  const pair = async (persona = 'iris') => {
    const secret = await proof(persona);
    const { pairingToken } = z
      .object({ pairingToken: z.string() })
      .parse(await (await post('account/start', { reconnect: true }, secret)).json());
    return post('devices/pair', { pairingToken, name: 'Offline iPhone' }, secret);
  };
  const device = z
    .object({ deviceId: z.uuid(), scope: z.uuid(), expiresAt: z.string() })
    .parse(await (await pair()).json());
  const binding = { scope: device.scope, endpoint: previous };
  const queue = await file.open(binding);
  await queue.append(original);
  return { app, browser, bridge, proof, pair, device, queue, phone, file, binding, preview };
}

it('requires the same verified owner after expiry but clears the local file on verified revocation', async () => {
  const { app, phone, pair, device, file, binding, bridge } = await mobile();
  await app.client().pair('Other phone', 'june');
  app.advance(12 * 3600000);
  const current = await phone.send('session', {});
  expect(current.headers.get('X-HerSpace-Session')).toBe('expired');
  expect(phone.paired).toBe(false);
  expect((await bridge.open()).session).toBeUndefined();
  expect(await file.binding()).toEqual({ ...binding, pending: 1 });
  expect((await pair('june')).status).toBe(409);
  expect(phone.paired).toBe(false);
  expect(await file.binding()).toEqual({ ...binding, pending: 1 });
  const recovered = z
    .object({ deviceId: z.uuid(), scope: z.uuid() })
    .parse(await (await pair()).json());
  expect(recovered.scope).toBe(device.scope);
  expect((await file.open(binding)).read().book.items[0]).toMatchObject(original);
  const other = await app.client().pair('Recovery', 'iris', true);
  await other.verify();
  await other.request('devices/' + recovered.deviceId, undefined, 200, 'DELETE');
  expect(await (await phone.send('session', {})).json()).toMatchObject({ authenticated: false });
  expect(phone.paired).toBe(false);
  expect(await file.binding()).toBeUndefined();
  expect((await bridge.open()).session).toBeUndefined();
});

it('keeps approved endpoint changes isolated, checked against the original owner and empty before switching', async () => {
  const { app, phone, proof, device, file, binding, bridge, preview } = await mobile();
  await app.client().pair('Other phone', 'june');
  const before = preview.mock.calls.length;
  phone.suspended = true;
  await expect(phone.send('state', {}, device)).rejects.toThrow(/Unlock/);
  phone.suspended = false;
  await expect(phone.changeEndpoint('https://unexpected.example.org', device, '')).rejects.toThrow(
    /approved/,
  );
  expect(preview.mock.calls.length).toBe(before);
  await expect(phone.confirmExit(false)).rejects.toThrow(/discard/);
  await expect(phone.changeEndpoint(endpoint, device, '')).rejects.toThrow(/discard/);
  expect(preview.mock.calls.length).toBe(before);
  await expect(phone.changeEndpoint(endpoint, device, await proof('june'), true)).rejects.toThrow(
    /original/,
  );
  expect(await file.binding()).toEqual({ ...binding, pending: 1 });
  expect(phone.paired).toBe(true);
  await phone.changeEndpoint(endpoint, device, await proof(), true);
  expect(phone.paired).toBe(false);
  expect(phone.origin).toBe(endpoint);
  expect(await file.binding()).toBeUndefined();
  expect(await bridge.open()).toMatchObject({ session: JSON.stringify({ origin: endpoint }) });
  const restarted = new PhoneTransport('ios', bridge);
  await restarted.prepare();
  expect(restarted.origin).toBe(endpoint);
  await expect(restarted.send('logs', {}, device)).rejects.toThrow(/changed/);
  await restarted.returnToDefault();
  expect(restarted.origin).toBe(binding.endpoint);
});

it('cancels a stalled connection without dropping the pending event or requiring AbortSignal.any', async () => {
  const file = new DraftFile(new DeviceFile());
  const queue = await file.open(target);
  await queue.append(original);
  const send = vi.fn();
  vi.useFakeTimers();
  try {
    const running = queue.sync({
      verify: (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('Timeout'))),
        ),
      send,
      accepted: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(15000);
    await running;
    expect(send).not.toHaveBeenCalled();
    expect(queue.read()).toMatchObject({
      status: 'offline',
      book: { items: [{ clientEventId: original.clientEventId }] },
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('reopens unanswered ratings, explicit choices and zero measurements exactly, retaining urgent craving text', async () => {
  const storage = new DeviceFile();
  const queue = await new DraftFile(storage).open(target);
  const blank = {
    ...original,
    payload: {
      ...original.payload,
      symptoms: [],
      pain_level: null,
      minimumLevel: 'normal' as const,
    },
  };
  expect(() => queue.append(blank)).toThrow(/Choose/);
  expect(() =>
    queue.append({
      ...blank,
      payload: { ...blank.payload, pain_level: 0, declined: ['pain_level'] },
    }),
  ).toThrow(/Clear/);
  const entry: Omit<Draft, 'review'> = {
    ...blank,
    payload: {
      ...blank.payload,
      hydration_glasses: 0,
      declined: ['energy_level'],
      cravings: 'I have chest pain',
    },
  };
  await queue.append(entry);
  queue.close();
  const reopened = await new DraftFile(storage).open(target);
  expect(reopened.read().book.alert).toBe(true);
  expect(reopened.read().book.items).toEqual([{ ...entry, review: false }]);
  const service = {
    verify: async () => target,
    send: async () => {
      const reply = response(entry.clientEventId);
      return {
        ...reply,
        log: {
          ...reply.log,
          created_at: new Date(Date.parse(entry.occurredAt) + 1000).toISOString(),
        },
      };
    },
    accepted: vi.fn(),
  };
  await reopened.sync(service);
  expect(reopened.read().status).toBe('unverified');
  expect(service.accepted).not.toHaveBeenCalled();
  expect(reopened.read().book.items).toEqual([{ ...entry, review: false }]);
});

it('retains a local capture when the receipt has a different zone, origin, revision or missing timeline', async () => {
  const storage = new DeviceFile();
  const queue = await new DraftFile(storage).open(target, 'ios');
  await queue.append(original);
  const reply = response(original.clientEventId);
  const accepted = vi.fn();
  for (const inconsistent of [
    { ...reply, origin: 'android' },
    { ...reply, timeZone: 'Europe/London' },
    { ...reply, episodeId: undefined },
    { ...reply, receipt: { ...reply.receipt, revision: 2 } },
  ]) {
    await queue.sync({ verify: async () => target, send: async () => inconsistent, accepted });
    expect(queue.read().status).toBe('unverified');
    expect(accepted).not.toHaveBeenCalled();
    expect(queue.read().book.items).toEqual([{ ...original, review: false }]);
  }
  await queue.sync({ verify: async () => target, send: async () => reply, accepted });
  expect(accepted).toHaveBeenCalledOnce();
  expect(queue.read().book.items).toHaveLength(0);
});

it('blocks cleanup of a different account or endpoint even when the clear was delayed', async () => {
  const storage = new DeviceFile();
  const file = new DraftFile(storage);
  await (await file.open(target, 'ios')).append(original);
  const saved = storage.value;
  for (const request of [
    { ...target, scope: randomUUID() },
    { ...target, endpoint: 'https://elsewhere.invalid' },
  ]) {
    await expect(file.clear(request)).rejects.toThrow(/original/);
    expect(storage.value).toBe(saved);
    expect((await file.open(target, 'ios')).read().book.items[0]).toMatchObject(original);
  }
  await file.clear(target);
  expect(storage.value).toBeUndefined();
});
it('backs off repeated interruptions without passing later entries or accepting a lost save', async () => {
  const storage = new DeviceFile();
  const file = new DraftFile(storage);
  const queue = await file.open(target, 'ios');
  await queue.append(original);
  const next = { ...original, clientEventId: randomUUID() };
  await queue.append(next);
  const keys: string[] = [];
  let down = true;
  const sink: Sink = {
    verify: async () => target,
    send: async (body) => {
      keys.push(body.clientEventId);
      if (down) throw Object.assign(new TypeError('Unavailable'), { status: 503 });
      return response(body.clientEventId);
    },
    accepted: vi.fn(),
  };
  for (let i = 0; i < 4; i++) await queue.sync(sink);
  expect(queue.read().status).toBe('stalled');
  expect(requiresAttention(queue.read())).toBe(true);
  expect(keys).toEqual(Array(4).fill(original.clientEventId));
  expect((await file.binding())?.pending).toBe(2);
  down = false;
  await queue.sync(sink);
  expect(keys.slice(-2)).toEqual([original.clientEventId, next.clientEventId]);
  expect(sink.accepted).toHaveBeenCalledTimes(2);
  expect(queue.read().book.items).toHaveLength(0);
  expect(requiresAttention(queue.read())).toBe(false);
});

it('requires exact context and symptom confirmation before releasing a saved check-in', () => {
  const saved = response(original.clientEventId);
  const payload = {
    ...original.payload,
    pregnancy_context: 'recent',
    symptoms: ['spotting', 'fatigue', 'spotting'],
  };
  const correct = {
    ...saved.log,
    pregnancy_context: 'recent',
    symptoms_json: ['fatigue', 'spotting'],
  };
  for (const log of [
    { ...correct, pregnancy_context: 'current' },
    { ...correct, pregnancy_context: null },
    { ...correct, symptoms_json: undefined },
    { ...correct, symptoms_json: ['fatigue'] },
    { ...correct, symptoms_json: ['bleeding', 'fatigue'] },
  ])
    expect(confirmedLog({ ...saved, log }, original, payload)).toBeUndefined();
  expect(confirmedLog({ ...saved, log: correct }, original, payload)?.log).toMatchObject(correct);
});

it.each(['ios', 'android'] as const)(
  'stores an uncertainty answer alone and preserves it across reopening on %s',
  async (origin) => {
    const storage = new DeviceFile();
    const file = new DraftFile(storage);
    const queue = await file.open(target, origin);
    const payload = {
      ...original.payload,
      minimumLevel: 'normal' as const,
      symptoms: [],
      pain_level: null,
      pregnancy_context: 'uncertain' as const,
    };
    await queue.append({ ...original, origin, payload });
    expect(queue.read().book.alert).toBe(false);
    queue.close();
    const reopened = await new DraftFile(storage).open(target, origin);
    expect(reopened.read().book.items).toHaveLength(1);
    expect(reopened.read().book.items[0]).toMatchObject({
      origin,
      episodeId: null,
      payload,
      clientEventId: original.clientEventId,
    });
  },
);

it('releases only the saved check-in values, warnings and movement count, including exact zero ratings and declined fields', async () => {
  const book = new DeviceFile();
  const queue = await new DraftFile(book).open(target, 'ios');
  const payload = {
    ...original.payload,
    cravings: 'Pears',
    declined: ['mood' as const],
    sleep_hours: 0,
    hydration_glasses: 0,
    energy_level: 2,
    free_text: 'Took a walk',
  };
  await queue.append({ ...original, payload });
  const accepted = vi.fn();
  const result = response(original.clientEventId);
  const log = {
    ...result.log,
    cravings: 'Pears',
    declined_json: ['mood'],
    sleep_hours: 0,
    hydration_glasses: 0,
    energy_level: 2,
    free_text: 'Took a walk',
  };
  const saved = { ...result, log };
  const attempt = async (value: object) =>
    queue.sync({ verify: async () => target, send: async () => value, accepted });
  for (const invalid of [
    ...[
      { free_text: '' },
      { cravings: null },
      { mood: 'low' },
      { declined_json: [] },
      { energy_level: 3 },
      { hydration_glasses: null },
      { pain_level: null },
      { sleep_hours: null },
      { fetal_kicks: 1 },
    ].map((patch) => ({ ...saved, log: { ...log, ...patch } })),
    { ...saved, safetyLevel: 'normal', safety: { ...result.safety, level: 'normal' } },
    { ...saved, memoryStatus: 'sending' },
  ]) {
    await attempt(invalid);
    expect(queue.read().status).toBe('unverified');
    expect(queue.read().book.items[0]?.payload).toEqual(payload);
    expect(accepted).not.toHaveBeenCalled();
  }
  await attempt(saved);
  expect(queue.read().book.items).toEqual([]);
  expect(accepted).toHaveBeenCalledOnce();
  const movement = {
    ...result,
    log: { ...result.log, symptoms_json: [], pain_level: null, fetal_kicks: 1 },
  };
  const kick = { fetal_kicks: 1 };
  expect(confirmedLog(movement, original, kick)).toBeDefined();
  for (const count of [0, null, 2, undefined])
    expect(
      confirmedLog({ ...movement, log: { ...movement.log, fetal_kicks: count } }, original, kick),
    ).toBeUndefined();
});

it('does not replace a period form with a receipt for a different flow, end, note or revision', () => {
  const payload = {
    start_date: '2026-12-24',
    end_date: '2026-12-26',
    flow_intensity: 'light',
    notes: 'Morning',
  };
  const { receipt } = response(original.clientEventId);
  const period = { ...payload, id: receipt.entryId, created_at: original.occurredAt };
  expect(confirmedPeriod({ receipt, period }, original, payload)).toBe(true);
  const screened = { ...payload, currentOrRecentPregnancy: true, minimumLevel: 'urgent' };
  expect(confirmedPeriod({ receipt, period }, original, screened)).toBe(false);
  for (const level of ['normal', 'caution', 'urgent'])
    expect(confirmedPeriod({ receipt, period, safety: { level } }, original, screened)).toBe(
      level === 'urgent',
    );
  for (const patch of [{ end_date: null }, { flow_intensity: 'heavy' }, { notes: '' }])
    expect(confirmedPeriod({ receipt, period: { ...period, ...patch } }, original, payload)).toBe(
      false,
    );
  expect(confirmedPeriod({ receipt: { ...receipt, revision: 2 }, period }, original, payload)).toBe(
    false,
  );
});
