import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyGateway, loadConfig, spriteGateway } from '../src/config.js';
import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { auditSpriteEnvironment } from '../src/connectors/telemetry.js';
import { liveSettings } from './fixtures.js';

describe('gateway requests', () => {
  let db: ReturnType<typeof openDatabase>;
  beforeEach(() => {
    db = openDatabase(':memory:');
  });
  afterEach(() => db.close());
  const request = {
    provider: 'box',
    method: 'GET',
    path: '/2.0/folders/123/items?limit=10',
  } as const;
  it.each([spriteGateway, legacyGateway])(
    'uses only %s with no provider credentials',
    async (base) => {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
      const client = new SpritesConnectorClient(
        loadConfig({ ...liveSettings, HERSPACE_GATEWAY_BASE_URL: base }),
        db,
        transport,
      );
      const res = await client.request({ ...request, connectionId: 'box-example' });
      expect(res.ok).toBe(true);
      const [url, options] = transport.mock.calls[0]!;
      expect(url).toBe(base + '/box/box-example/2.0/folders/123/items?limit=10');
      expect(new Headers(options?.headers).has('authorization')).toBe(false);
      expect(options?.redirect).toBe('error');
      expect(repositories(db).traces.list()[0]).toMatchObject({
        outcome: 'ok',
        gateway_path: 'box/:connection/2.0/folders/:id/items',
      });
      await expect(
        client.request({ ...request, headers: { Authorization: 'test' } }),
      ).rejects.toThrow();
      await expect(client.request({ ...request, path: '/../files' })).rejects.toThrow();
      await expect(client.request({ ...request, path: '/files?api_key=value' })).rejects.toThrow();
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );
  it.each([403, 405])('records gateway refusal %s with no personal content', async (status) => {
    const client = new SpritesConnectorClient(
      loadConfig(liveSettings),
      db,
      async () => new Response('private', { status }),
    );
    await client.request({
      provider: 'box',
      method: 'DELETE',
      path: '2.0/files/private?name=private',
      body: 'private',
    });
    const traces = repositories(db).traces.list();
    expect(traces[0]).toMatchObject({ outcome: 'blocked_by_gateway', status_code: status });
    expect(JSON.stringify(traces)).not.toContain('private');
  });
  it('never sends a preview request over the network and labels simulated refusals', async () => {
    const transport = vi.fn<typeof fetch>();
    const client = new SpritesConnectorClient(loadConfig({}), db, transport);
    const res = await client.request({
      ...request,
      preview: () => new Response(null, { status: 403 }),
    });
    expect(res.status).toBe(403);
    expect(repositories(db).traces.list()[0]).toMatchObject({
      outcome: 'preview_mock',
      note: 'Simulated refusal',
    });
    await expect(client.request(request)).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
  it('never falls back to a fixture in live mode after a network failure', async () => {
    const preview = vi.fn(() => new Response('demo'));
    const client = new SpritesConnectorClient(loadConfig(liveSettings), db, async () => {
      throw new Error('sensitive');
    });
    await expect(client.request({ ...request, preview })).rejects.toThrow(
      'box connector unavailable (0)',
    );
    expect(preview).not.toHaveBeenCalled();
    const trace = repositories(db).traces.list()[0];
    expect(trace?.outcome).toBe('error');
    expect(trace?.note).not.toContain('sensitive');
  });
  it('persists the newest 40 calls across restarts even with matching timestamps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herspace-traces-'));
    const path = join(dir, 'logs.db');
    let disk = openDatabase(path);
    try {
      let status = 200;
      const client = new SpritesConnectorClient(
        loadConfig(liveSettings),
        disk,
        async () => new Response(null, { status: status++ }),
      );
      for (let i = 0; i < 45; i++) await client.request(request);
      disk.close();
      disk = openDatabase(path);
      expect(
        repositories(disk)
          .traces.list()
          .map((t) => t.status_code),
      ).toEqual(Array.from({ length: 40 }, (_, i) => 244 - i));
    } finally {
      disk.close();
      rmSync(dir, { recursive: true });
    }
  });
});

it('audits names without copying secret values', () => {
  const clean = auditSpriteEnvironment({
    ...liveSettings,
    HERSPACE_WORKOS_CONN_ID: 'workos-example',
  });
  expect(clean.zeroKeysVerified).toBe(true);
  expect(clean.configuredConnectors).toHaveLength(5);
  expect(clean.configuredConnectors[0]).toEqual({
    provider: 'box',
    connectionId: 'box-example',
    mode: 'live',
  });
  const names = [
    'BOX_ACCESS_TOKEN',
    'DEEPGRAM_API_KEY',
    'PINECONE_KEY',
    'OPENAI_KEY',
    'ANTHROPIC_KEY',
    'OPENROUTER_KEY',
    'GEMINI_KEY',
    'WORKOS_API_KEY',
    'WORKOS_KEY',
    'LLM_KEY',
    'SOME_TOKEN',
    'A_SECRET',
    'AN_API_KEY',
  ];
  const audit = auditSpriteEnvironment(
    Object.fromEntries(names.map((name) => [name, 'never disclose'])),
  );
  expect(audit.zeroKeysVerified).toBe(false);
  expect(audit.leakedKeyNames).toEqual(names.sort());
  expect(JSON.stringify(audit)).not.toContain('never disclose');
});
