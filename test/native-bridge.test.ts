import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { accessFixture, type Fixture } from './access-fixture.js';
import { surface, appLink, verifiedOrigin, PhoneTransport } from '../www/src/native/runtime.js';

let service: Fixture | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await service?.close();
  service = undefined;
});

const origins = { ios: 'capacitor://localhost', android: 'https://localhost' };
const grant = z.object({
  deviceId: z.uuid(),
  scope: z.uuid(),
  token: z.string().length(43),
  expiresAt: z.iso.datetime(),
});

function storage() {
  let saved: string | undefined;
  return {
    open: vi.fn(async () => ({ origin: '', debug: true, session: saved })),
    store: vi.fn(async ({ session }: { session?: string }) => {
      saved = session;
    }),
  };
}

it('routes native cold starts before the site and accepts only explicit, inert app links', () => {
  for (const platform of Object.keys(origins)) {
    for (const path of ['/', '/download', '/app', '/privacy'])
      expect(surface(true, platform, path)).toEqual({ platform, companion: true });
  }
  expect(surface(false, 'web', '/').companion).toBe(false);
  expect(surface(false, 'web', '/apple').companion).toBe(false);
  expect(surface(false, 'web', '/app/').companion).toBe(true);
  expect(() => surface(true, 'fake', '/')).toThrow();
  expect(appLink('herspace://app/care')).toBe('Care');
  for (const url of [
    'herspace://app/care?token=secret',
    'herspace://app/../vault',
    'herspace://app/accounts',
    'https://host/app/friend',
    'herspace://evil/today',
  ])
    expect(appLink(url)).toBeUndefined();
});

it('keeps web requests same-origin and preview addresses out of production', async () => {
  const bridge = storage();
  expect(verifiedOrigin({ origin: '', debug: true })).toBe('http://127.0.0.1:8096');
  expect(verifiedOrigin({ origin: '', debug: false })).toBe('');
  expect(verifiedOrigin({ origin: 'https://access.example.org', debug: false })).toBe(
    'https://access.example.org',
  );
  for (const origin of [
    'http://site.net',
    'http://127.0.0.1:8096',
    'https://a@b.co',
    'https://access.example.org/',
    'https://host:3000',
    'https://example.org/#x',
  ])
    expect(() => verifiedOrigin({ origin, debug: false })).toThrow();
  const fetch = vi.fn(async () => Response.json({ authenticated: false }));
  vi.stubGlobal('fetch', fetch);
  const browser = new PhoneTransport('web', bridge);
  await browser.prepare();
  await browser.send('session', { method: 'GET' });
  expect(fetch).toHaveBeenCalledWith('/api/session', { method: 'GET' });
  expect(bridge.open).not.toHaveBeenCalled();
  const phone = new PhoneTransport('ios', bridge);
  await expect(phone.send('../personal', {})).rejects.toThrow(/outside/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['ios', 'android'] as const)(
  'keeps %s reads, writes, refresh and event reconnect bound to one device',
  async (platform) => {
    const fixture = (service = await accessFixture());
    const base = fixture.client().base();
    const origin = origins[platform];
    const headers = { 'x-herspace-request': '1', origin, 'sec-fetch-site': 'cross-site' };
    const preflight = await fetch(base + '/api/events?schedule=1', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers':
          'authorization, x-herspace-request, x-herspace-scope, X-HerSpace-Device',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');
    expect(preflight.headers.get('vary')).toContain('Origin');
    const browser = await fixture.client().pair();
    expect((await browser.raw('state', undefined, 'GET', { origin })).status).toBe(403);
    const network = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
      expect(input.origin).toBe('http://127.0.0.1:8096');
      expect(init.credentials).toBe('omit');
      expect(init.redirect).toBe('error');
      expect(input.search).not.toContain('token');
      const sent = new Headers(init.headers);
      expect(sent.has('cookie')).toBe(false);
      for (const [name, value] of Object.entries(headers)) sent.set(name, value);
      const res = await network(base + input.pathname + input.search, { ...init, headers: sent });
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.has('set-cookie')).toBe(false);
      return res;
    });
    const bridge = storage();
    const phone = new PhoneTransport(platform, bridge);
    const post = (body: object, extra: Record<string, string> = {}) => ({
      method: 'POST',
      headers: { ...extra, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect((await phone.send('state', {})).status).toBe(401);
    const identity = await phone.send('identity/preview', post({ persona: 'iris' }));
    const proof = z.object({ proof: z.string() }).parse(await identity.json()).proof;
    const auth = { 'x-herspace-verification': proof };
    const setup = await phone.send('account/start', post({ reconnect: true }, auth));
    const ticket = z.object({ pairingToken: z.string() }).parse(await setup.json());
    const response = await phone.send('devices/pair', post({ ...ticket, name: 'New phone' }, auth));
    const owner = grant.parse(await response.json());
    expect(owner.scope).toBe(browser.scope);
    expect(owner.deviceId).not.toBe(browser.id);
    expect(bridge.store).toHaveBeenCalledTimes(1);
    const returned = new PhoneTransport(platform, bridge);
    const binding = { 'x-herspace-device': owner.deviceId, 'x-herspace-scope': owner.scope };
    expect((await returned.send('session', {})).status).toBe(200);
    await expect(returned.send('state', {}, { ...owner, deviceId: browser.id })).rejects.toThrow(
      /changed/,
    );
    expect((await returned.send('state', { headers: binding }, owner)).status).toBe(200);
    const events = async () => {
      const stream = await returned.send('events?schedule=1', { headers: binding }, owner);
      expect(stream.headers.get('content-type')).toContain('text/event-stream');
      const reader = stream.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(': connected');
      return reader;
    };
    const first = await events();
    const changed = await returned.send('session/refresh', post({}, binding), owner);
    const next = grant.parse(await changed.json());
    expect(next.token).not.toBe(owner.token);
    expect((await first.read()).done).toBe(true);
    const reopened = await events();
    const stale = await network(base + '/api/state', {
      headers: { ...headers, authorization: 'Bearer ' + owner.token },
    });
    expect(stale.status).toBe(401);
    const mismatch = await network(base + '/api/state', {
      headers: { origin: base, authorization: 'Bearer ' + next.token },
    });
    expect(mismatch.status).toBe(403);
    const renewed = await returned.send('session/refresh', post({}, binding), owner);
    expect(renewed.status).toBe(200);
    expect((await reopened.read()).done).toBe(true);
    fixture.advance(12 * 3600000);
    expect((await returned.send('state', { headers: binding }, owner)).status).toBe(401);
    expect(returned.paired).toBe(false);
    expect((await bridge.open()).session).toBeUndefined();
  },
);

it('denies credentialed or unsupported cross-origin calls and isolates ephemeral sample state', async () => {
  const fixture = (service = await accessFixture());
  const base = fixture.client().base();
  for (const origin of [
    'http://localhost',
    'capacitor://localhost:8080',
    'null',
    'https://localhost.example.com',
    'https://localhost:5173',
  ]) {
    const denied = await fetch(base + '/api/state', {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'GET' },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.has('access-control-allow-origin')).toBe(false);
  }
  const headers = {
    origin: origins.android,
    'x-herspace-request': '1',
    'content-type': 'application/json',
  };
  const invalid = await fetch(base + '/api/state', {
    method: 'OPTIONS',
    headers: {
      ...headers,
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'x-foreign',
    },
  });
  expect(invalid.status).toBe(403);
  const sample = await fetch(base + '/api/sample/start', { method: 'POST', headers, body: '{}' });
  const key = sample.headers.get('x-herspace-sample');
  expect(key).toHaveLength(43);
  expect(sample.headers.has('set-cookie')).toBe(false);
  const sampleHeaders = { ...headers, 'x-herspace-sample': key! };
  expect((await fetch(base + '/api/sample/state', { headers: sampleHeaders })).status).toBe(200);
  expect((await fetch(base + '/api/state', { headers: sampleHeaders })).status).toBe(409);
  expect(
    (await fetch(base + '/api/sample/exit', { method: 'POST', headers: sampleHeaders, body: '{}' }))
      .status,
  ).toBe(200);
  expect((await fetch(base + '/api/sample/state', { headers: sampleHeaders })).status).toBe(401);
});

it.each(['ios', 'android'] as const)(
  'does not clear a renewed %s credential when an old response arrives late',
  async (platform) => {
    const bridge = storage();
    const origin = 'https://app.invalid';
    const device = {
      origin,
      deviceId: crypto.randomUUID(),
      scope: crypto.randomUUID(),
      token: 'a'.repeat(43),
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    };
    bridge.open.mockResolvedValue({ origin, debug: false, session: JSON.stringify(device) });
    const phone = new PhoneTransport(platform, bridge);
    await phone.prepare();
    const stale = Promise.withResolvers<Response>();
    const begun = Promise.withResolvers<void>();
    const renewal = Promise.withResolvers<Response>();
    const network = vi.fn(async (url: URL) => {
      if (url.pathname === '/api/session/refresh') return renewal.promise;
      begun.resolve();
      return stale.promise;
    });
    vi.stubGlobal('fetch', network);
    const read = phone.send('state', {}, device);
    await begun.promise;
    const a = phone.send('session/refresh', { method: 'POST' }, device);
    const b = phone.send('session/refresh', { method: 'POST' }, device);
    stale.resolve(
      new Response(null, { status: 401, headers: { 'X-HerSpace-Session': 'expired' } }),
    );
    const response = Response.json({ ...device, token: 'b'.repeat(43) });
    renewal.resolve(response);
    await expect(read).rejects.toThrow(/session renewed/);
    expect((await a).ok).toBe(true);
    expect((await b).ok).toBe(true);
    expect(phone.paired).toBe(true);
    expect(
      network.mock.calls.filter(([url]) => url.pathname === '/api/session/refresh'),
    ).toHaveLength(1);
    expect(bridge.store).toHaveBeenCalledTimes(1);
  },
);
