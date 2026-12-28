import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { z } from 'zod';
import { createLocalAccess } from '../src/access/service.js';

export async function accessFixture(
  options: Partial<Parameters<typeof createLocalAccess>[0]> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'herspace-access-'));
  let current = new Date('2026-12-28T12:00:00.000Z');
  const clock = () => current;
  const start = async () => {
    const instance = createLocalAccess({ directory, clock, ...options });
    instance.server.listen(0, '127.0.0.1');
    await once(instance.server, 'listening');
    const address = instance.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address.');
    return { instance, base: 'http://127.0.0.1:' + address.port };
  };
  let service = await start();
  let closed = false;
  return {
    directory,
    clock,
    client: () => new Client(() => service.base),
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
    restart: async (whileStopped?: () => void) => {
      await service.instance.close();
      whileStopped?.();
      service = await start();
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await service.instance.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
export type Fixture = Awaited<ReturnType<typeof accessFixture>>;
export class Client {
  cookie = '';
  proof = '';
  id = '';
  scope = '';
  constructor(readonly base: () => string) {}
  async raw(
    path: string,
    body?: object,
    method = body ? 'POST' : 'GET',
    headers: Record<string, string> = {},
  ) {
    const form = body instanceof FormData;
    const res = await fetch(this.base() + '/api/' + path, {
      method,
      headers: {
        origin: this.base(),
        cookie: this.cookie,
        'x-herspace-request': '1',
        'x-herspace-client': 'web-0.1',
        'x-herspace-verification': this.proof,
        'x-herspace-scope': this.scope,
        ...(form ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: form ? body : body ? JSON.stringify(body) : undefined,
    });
    const next = res.headers.get('set-cookie');
    if (next) {
      expect(next).toMatch(
        /^__Host-herspace_(device|sample)=.*; Path=\/; Secure; HttpOnly; SameSite=Strict;/,
      );
      this.cookie = next.split(';')[0]!;
    }
    return res;
  }
  async request(
    path: string,
    body?: object,
    status = 200,
    method = body ? 'POST' : 'GET',
    headers: Record<string, string> = {},
  ) {
    const res = await this.raw(path, body, method, headers);
    expect(res.status, method + ' ' + path).toBe(status);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const result: unknown = await res.json();
    return result;
  }
  async verify(persona = 'iris') {
    const result = await this.request('identity/preview', { persona });
    this.proof = z.object({ proof: z.string(), synthetic: z.literal(true) }).parse(result).proof;
  }
  async start(reconnect = false) {
    const result = await this.request('account/start', { reconnect });
    return z
      .object({ status: z.literal('ready'), reference: z.uuid(), pairingToken: z.string() })
      .parse(result);
  }
  async pair(name = 'My phone', persona = 'iris', reconnect = false) {
    await this.verify(persona);
    const { pairingToken } = await this.start(reconnect);
    const response = await this.request('devices/pair', { name, pairingToken });
    const data = z
      .object({
        authenticated: z.literal(true),
        deviceId: z.uuid(),
        scope: z.uuid(),
        expiresAt: z.iso.datetime(),
      })
      .strict()
      .parse(response);
    this.scope = data.scope;
    this.id = data.deviceId;
    this.proof = '';
    return this;
  }
}
