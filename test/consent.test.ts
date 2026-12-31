import { openNotice, readNotice } from '../src/storage/notices.js';
import { afterEach, it, expect, vi } from 'vitest';
import { z } from 'zod';
import type { PersonalGate, ProviderTerms } from '../src/access/sessions.js';
import { loadConfig } from '../src/config.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { createRuntime } from '../src/server/runtime.js';
import { openDatabase } from '../src/storage/db.js';
import { saveLog } from '../src/server/actions.js';
import { companionTurn } from '../src/agent/orchestrator.js';
import { accessFixture, type Client } from './access-fixture.js';
import { liveSettings, now } from './fixtures.js';
import { consentPurpose, type Purpose } from '../src/domain/consent.js';
import { remember } from '../src/agent/memory.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});
async function home() {
  const app = await accessFixture();
  cleanups.push(app.close);
  const client = await app.client().pair();
  return { app, client };
}
const choose = (client: Client, purpose: Purpose, granted: boolean) =>
  client.request('consents/' + purpose, { granted, version: 1 }, 200, 'PUT');
const settings = z.object({
  consents: z.array(
    z.object({
      purpose: consentPurpose,
      enabled: z.boolean(),
      granted: z.boolean(),
      status: z.string(),
      recipient: z.string(),
      version: z.number(),
      retention: z.string(),
      removal: z.string(),
      grantedAt: z.string().nullable(),
      withdrawnAt: z.string().nullable(),
    }),
  ),
});

it('starts off, supports local tracking and clinician guidance with no provider requests', async () => {
  const calls = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  const { app, client } = await home();
  const { consents } = settings.parse(await client.request('consents'));
  expect(consents.map((c) => c.purpose)).toEqual(consentPurpose.options);
  expect(consents.every((c) => !c.granted && !c.enabled && c.retention && c.removal)).toBe(true);
  expect(await client.request('logs', { pain_level: 7, symptoms: ['cramps'] })).toMatchObject({
    memorySynced: false,
  });
  expect(await client.request('state')).toMatchObject({ todayLog: { pain_level: 7 } });
  await client.request('relief/catalog');
  expect(
    await client.request('companion/chat', { text: 'How can I record cramps?' }),
  ).toMatchObject({
    audioBase64: null,
    memorySynced: false,
    memoryCitations: [],
    replyText: expect.any(String),
  });
  expect(
    await client.request('companion/chat', { text: 'Sudden severe abdominal pain' }),
  ).toMatchObject({ safetyLevel: 'urgent', suggestedActivities: [] });
  await client.request('companion/voice', {}, 403);
  await client.request('vault/sync', {}, 403);
  await client.request('vault/visit-brief', { saveToBox: true }, 403);
  expect(await client.request('vault/visit-brief', {})).toMatchObject({
    destination: 'local',
    markdown: expect.stringContaining('7'),
  });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(app.directory + '/spaces/' + client.scope + '.db', {
    readOnly: true,
  });
  try {
    expect(
      db.prepare("SELECT count(*) n FROM reminders WHERE kind='relief_checkin'").get()?.n,
    ).toBe(1);
  } finally {
    db.close();
  }
  expect(calls).not.toHaveBeenCalled();
});

it('separates Box access and derived content, requires explicit sharing and persists revocation', async () => {
  const { client, app } = await home();
  const calls = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  await client.request('consents/box', { granted: true, version: 99 }, 409, 'PUT');
  await choose(client, 'box', true);
  const report = await client.request('vault/sync', {});
  expect(report).toMatchObject({ records: [{ record_kind: 'lab_panel', pinecone_synced: 0 }] });
  expect(calls.mock.calls.length).toBeGreaterThan(0);
  expect(calls.mock.calls.every(([r]) => r.provider === 'box')).toBe(true);
  calls.mockClear();
  const preview = z
    .object({
      record: z.object({ id: z.uuid() }),
      destination: z.literal('local'),
      pdfBase64: z.string().min(40),
    })
    .parse(await client.request('vault/visit-brief', {}));
  expect(preview).toMatchObject({ destination: 'local' });
  expect(calls).not.toHaveBeenCalled();
  await client.request('vault/visit-brief', { saveToBox: true }, 422);
  expect(
    await client.request('vault/visit-brief', { saveToBox: true, previewId: preview.record.id }),
  ).toMatchObject({
    destination: 'box',
    record: { id: preview.record.id },
    pdfBase64: preview.pdfBase64,
  });
  const off = settings
    .parse(await choose(client, 'box', false))
    .consents.find((c) => c.purpose === 'box');
  expect(off).toMatchObject({
    granted: false,
    status: 'off',
    grantedAt: expect.any(String),
    withdrawnAt: expect.any(String),
  });
  calls.mockClear();
  await app.restart();
  await client.request('vault/sync', {}, 403);
  expect(await client.request('vault/records')).toMatchObject({
    records: expect.arrayContaining([expect.objectContaining({ record_kind: 'lab_panel' })]),
  });
  await client.request('state');
  expect(calls).not.toHaveBeenCalled();
  await choose(client, 'model', true);
  expect(
    await client.request('companion/chat', { text: 'How can I prepare for a visit?' }),
  ).toMatchObject({ recordCitations: [], memoryCitations: [], memorySynced: false });
  expect(calls.mock.calls.map(([r]) => r.provider)).toEqual(['llm']);
  expect(JSON.stringify(calls.mock.calls[0]?.[0].body)).not.toMatch(
    /ferritin|hemoglobin|blood panel/i,
  );
});

it('never backfills or resurrects entries after memory is turned off and on', async () => {
  const { client, app } = await home();
  await client.request('logs', { free_text: 'first private note' });
  const calls = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  await choose(client, 'memory', true);
  await choose(client, 'document-memory', true);
  await client.request('state');
  await client.request('relief/catalog');
  expect(calls).not.toHaveBeenCalled();
  expect(await client.request('logs', { free_text: 'second synthetic sample' })).toMatchObject({
    memorySynced: true,
  });
  expect(calls.mock.calls.map(([r]) => r.provider)).toEqual(['pinecone']);
  expect(await client.request('companion/chat', { text: 'second synthetic sample' })).toMatchObject(
    {
      memoryCitations: expect.arrayContaining([
        expect.objectContaining({ kind: 'symptom_episode' }),
      ]),
    },
  );
  const choices = settings.parse(await choose(client, 'memory', false)).consents;
  expect(choices.find((c) => c.purpose === 'document-memory')?.granted).toBe(false);
  await choose(client, 'memory', true);
  expect(await client.request('companion/chat', { text: 'second synthetic sample' })).toMatchObject(
    { memoryCitations: [] },
  );
  calls.mockClear();
  await app.restart();
  await client.request('state');
  expect(calls).not.toHaveBeenCalled();
  const consent = settings
    .parse(await client.request('consents'))
    .consents.find((c) => c.purpose === 'memory');
  expect(consent?.enabled).toBe(true);
});

function terms(connection: string): ProviderTerms {
  return {
    environment: 'env1',
    connection,
    account: 'same-verified-account',
    retention: 'Fixture only',
    removal: 'Fixture cleanup',
    version: 1,
  };
}
async function services(fetchImpl: typeof fetch, mode: 'live' | 'preview' = 'live') {
  const db = openDatabase(':memory:');
  cleanups.push(() => db.close());
  const gate: PersonalGate = {
    environment: 'env1',
    authorize: () => {
      throw new Error('Not an HTTP request');
    },
    scheduler: () => false,
    providers: {
      box: terms('box-example'),
      llm: terms('model-example'),
      deepgram: terms('voice-example'),
      pinecone: terms('pinecone-example'),
      workos: terms('activity-example'),
    },
  };
  const config = loadConfig({
    ...liveSettings,
    HERSPACE_CONNECTOR_MODE: mode,
    HERSPACE_LLM_PROVIDER: 'openai',
    HERSPACE_WORKOS_CONN_ID: 'activity-example',
    HERSPACE_WORKOS_ORG_ID: 'org',
    HERSPACE_SURFACE: 'personal',
  });
  const runtime = createRuntime({ db, config, fetchImpl, gate, clock: () => new Date(now) });
  return { ...(await runtime.forProfile('owner')), gate, config };
}

it.each(['memory', 'model', 'voice', 'box', 'audit'] as const)(
  'contains a %s outage and recovers on a subsequent permitted action',
  async (purpose) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const scope = await services(fetchImpl);
    const { consent, profile, now, store } = scope;
    consent.decide(purpose, true, 1);
    const action = async () => {
      if (purpose === 'box') return scope.box.ensureFolderStructure();
      if (purpose === 'audit') return scope.access.audit('mode.switched', now);
      if (purpose === 'memory') return saveLog(scope, { pain_level: 3 });
      return companionTurn(scope, profile, { text: 'Hello again', spoken: true }, now);
    };
    if (purpose === 'box' || purpose === 'audit')
      await expect(action()).rejects.toThrow(/unavailable/);
    else if (purpose === 'memory') expect(await action()).toMatchObject({ memorySynced: false });
    else
      expect(await action()).toMatchObject({
        audioBase64: null,
        replyText: expect.any(String),
        safetyLevel: 'normal',
      });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(consent.list().find((c) => c.purpose === purpose)?.status).toBe('degraded');
    await saveLog(scope, { symptoms: ['chest_pain'] });
    expect(store.logs.list({ profile_id: 'owner' })[0]?.symptoms_json).toEqual(['chest_pain']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const notice = openNotice(scope.db, profile.id);
    expect(notice?.action).toBe('emergency');
    expect(readNotice(scope.db, profile.id, notice!.id, now)).toBe(true);
    expect(openNotice(scope.db, profile.id)).toBeNull();
    let saved: Record<string, unknown> | undefined;
    fetchImpl.mockImplementation(async (url, init) => {
      if (purpose === 'memory') {
        if (String(url).endsWith('/documents/upsert')) {
          saved = JSON.parse(String(init?.body)).documents[0];
          return Response.json({ upserted_count: 1 });
        }
        if (saved && String(url).endsWith('/documents/fetch'))
          return Response.json({
            namespace: 'user:env1',
            documents: { [String(saved._id)]: saved },
          });
        throw new Error('Unexpected index request');
      }
      if (String(url).includes('/folders/'))
        return Response.json({
          entries: ['HerSpace', 'Records', 'VisitBriefs'].map((name, i) => ({
            name,
            type: 'folder',
            id: String(i + 1),
          })),
        });
      if (purpose === 'voice')
        return new Response(new Uint8Array([2, 1]), { headers: { 'Content-Type': 'audio/mpeg' } });
      return Response.json({
        id: 'response_id',
        model: liveSettings.HERSPACE_LLM_MODEL,
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({ opening: 'listen', focus: 'listen', activityId: null }),
            },
          },
        ],
      });
    });
    await action();
    expect(consent.list().find((c) => c.purpose === purpose)?.status).toBe('on');
    expect(
      consent
        .list()
        .filter((c) => c.enabled)
        .map((c) => c.purpose),
    ).toEqual([purpose]);
    expect(
      store.traces
        .list()
        .every((t) => !t.gateway_path.includes('env1') && !t.note.includes('Hello')),
    ).toBe(true);
  },
);

it('rechecks withdrawal and regrant while an operation is waiting, even inside a multi-call transfer', async () => {
  const gate = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>();
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
    started.resolve();
    await gate.promise;
    return Response.json({ entries: [] });
  });
  const { box, consent, memory } = await services(fetchImpl);
  consent.decide('box', true, 1);
  consent.decide('memory', true, 1);
  const deferred = consent.run(async () => {
    await gate.promise;
    return remember(memory, {
      id: 'queued',
      kind: 'symptom_episode',
      profileId: 'owner',
      text: 'new entry',
      metadata: { recordedDate: '2026-12-28' },
    });
  });
  const waiting = consent.run(() => box.ensureFolderStructure());
  await started.promise;
  for (const purpose of ['memory', 'box'] as const) {
    consent.decide(purpose, false, 1);
    consent.decide(purpose, true, 1);
  }
  gate.resolve();
  await expect(waiting).rejects.toThrow();
  expect(await deferred).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('rejects mismatched Box bindings and unavailable live features without mocking private data', async () => {
  const transport = vi.fn<typeof fetch>();
  const personal = await services(transport, 'preview');
  expect(personal.consent.list().every((c) => c.status === 'unavailable')).toBe(true);
  expect(() => personal.consent.decide('model', true, 1)).toThrow(/unavailable/);
  const reply = await companionTurn(
    personal,
    personal.profile,
    { text: 'I am tired' },
    personal.now,
  );
  expect(reply.audioBase64).toBeNull();
  expect(personal.store.traces.list()).toEqual([]);
  const { consent, gate } = await services(transport);
  const box = gate.providers!.box!;
  box.environment = 'unrelated';
  expect(() => consent.decide('box', true, 1)).toThrow();
  box.environment = 'env1';
  consent.decide('box', true, 1);
  consent.decide('box', false, 1);
  box.account = 'different';
  expect(() => consent.decide('box', true, 1)).toThrow();
  const local = loadConfig({ HERSPACE_SURFACE: 'personal', HERSPACE_CONNECTOR_MODE: 'live' });
  const db = openDatabase(':memory:');
  cleanups.push(() => db.close());
  const runtime = createRuntime({ db, gate, config: local, fetchImpl: transport });
  const owner = await runtime.forProfile('owner');
  expect(owner.consent.list().every((c) => c.status === 'unavailable')).toBe(true);
  expect(await saveLog(owner, { mood: 'calm' })).toMatchObject({ memorySynced: false });
  expect(transport).not.toHaveBeenCalled();
});

it('distinguishes an explicit decline from a failed request and a withdrawal from an earlier response', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  const scope = await services(transport);
  const { consent } = scope;
  const status = () => consent.list().find((x) => x.purpose === 'box');
  expect(status()).toMatchObject({
    availability: 'configured',
    permission: 'undecided',
    enabled: false,
    latestJob: null,
  });
  consent.decide('box', false, 1);
  expect(status()).toMatchObject({
    availability: 'configured',
    permission: 'declined',
    enabled: false,
    status: 'off',
    latestJob: null,
  });
  await expect(scope.box.ensureFolderStructure()).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  expect(status()?.latestJob).toBeNull();
  consent.decide('box', true, 1);
  await expect(scope.box.ensureFolderStructure()).rejects.toThrow();
  expect(status()).toMatchObject({
    availability: 'degraded',
    permission: 'allowed',
    enabled: true,
    latestJob: { stage: 'refused', currentGrant: true },
  });
  const request = status()!.latestJob!;
  expect(consent.inspectOperation(request.id)).toEqual({ ...request, affectedRecord: null });
  consent.decide('box', false, 1);
  expect(status()).toMatchObject({
    availability: 'configured',
    permission: 'withdrawn',
    status: 'off',
    enabled: false,
    latestJob: { stage: 'refused', currentGrant: false },
  });
  consent.decide('box', true, 1);
  expect(status()).toMatchObject({ status: 'on', latestJob: { currentGrant: false } });
  scope.gate.providers!.box = { ...terms('unassigned'), version: 2 };
  expect(status()).toMatchObject({
    availability: 'unavailable',
    permission: 'review',
    enabled: false,
    latestJob: null,
  });
  expect(consent.inspectOperation(request.id)).toBeNull();
});

const transfers = [
  ['box', 'box', 'folders/0', null],
  ['voice', 'deepgram', 'listen', null],
  ['model', 'llm', 'chat/completions', null],
  ['memory', 'pinecone', 'documents/search', null],
  ['document-memory', 'pinecone', 'documents/upsert', 'memory'],
  ['document-model', 'llm', 'chat/completions', 'model'],
  ['audit', 'workos', 'audit_logs/events', null],
] as const;

it.each(transfers)(
  'pins %s permission at dispatch and through the final response byte, including outside the original request',
  async (purpose, provider, path, parent) => {
    const blocked = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const transport = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                reading.resolve();
                await blocked.promise;
                controller.enqueue(Uint8Array.of(57));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const { consent, config, db, gate } = await services(transport);
    gate.verifyConnector = async () => () => {};
    const gateway = new SpritesConnectorClient(config, db, transport, consent, gate);
    const request = async (beforeSend?: () => void) => {
      const send = () => gateway.request({ provider, path, method: 'POST', beforeSend });
      return purpose === 'document-model' || purpose === 'document-memory'
        ? consent.withDocument(purpose, send)
        : send();
    };
    const allow = () => {
      if (parent) consent.decide(parent, true, 1);
      consent.decide(purpose, true, 1);
    };
    const stop = () => consent.decide(parent ?? purpose, false, 1);
    if (parent) expect(() => consent.decide(purpose, true, 1)).toThrow(/related use/);
    await expect(request()).rejects.toThrow();
    allow();
    expect(
      consent
        .list()
        .filter((c) => c.enabled)
        .map((c) => c.purpose),
    ).toEqual(parent ? [parent, purpose] : [purpose]);
    await expect(
      request(() => {
        stop();
        allow();
      }),
    ).rejects.toThrow(/Sharing changed/);
    expect(transport).not.toHaveBeenCalled();
    const reply = await consent.run(() => request());
    const pending = reply.text();
    await reading.promise;
    stop();
    expect(consent.allows(purpose)).toBe(false);
    allow();
    blocked.resolve();
    await expect(pending).rejects.toThrow(/Sharing changed/);
    expect(transport).toHaveBeenCalledTimes(1);
    const history = consent.history(purpose);
    expect(history.grants).toHaveLength(3);
    expect(history.grants[1]).toMatchObject({
      requests: 1,
      lastRequest: now,
      withdrawnAt: now,
      terms: { retention: 'Fixture only', removal: 'Fixture cleanup' },
    });
    expect(history.grants[0]?.requests).toBe(0);
    expect(JSON.stringify(history)).not.toMatch(
      /example|env1|destination|account_digest|commitment|approval|provider_id/,
    );
    if (parent) {
      expect(consent.history(parent).grants.every((c) => c.requests === 0)).toBe(true);
      consent.decide(purpose, false, 1);
      expect(consent.allows(parent)).toBe(true);
      expect(consent.allows(purpose)).toBe(false);
    }
  },
);

it('keeps the original source guard and device check attached to a detached document response', async () => {
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response('isolated'));
  const { consent, config, db, gate } = await services(transport);
  const gateway = new SpritesConnectorClient(config, db, transport, consent, gate);
  consent.decide('model', true, 1);
  consent.decide('document-model', true, 1);
  let active = true,
    original = true;
  const fetchReply = () =>
    consent.run(
      () =>
        consent.whileCurrent(
          () => {
            if (!original) throw new Error('Revision retired');
          },
          () =>
            consent.withDocument('document-model', () =>
              gateway.request({ provider: 'llm', path: 'messages', method: 'POST' }),
            ),
        ),
      () => {
        if (!active) throw new Error('Device disconnected');
      },
    );
  const changed = await fetchReply();
  original = false;
  await expect(changed.text()).rejects.toThrow(/Revision retired/);
  original = true;
  const revoked = await fetchReply();
  active = false;
  await expect(revoked.text()).rejects.toThrow(/Device disconnected/);
  active = true;
  const withdrawn = await fetchReply();
  consent.decide('document-model', false, 1);
  expect(consent.allows('model')).toBe(true);
  await expect(withdrawn.text()).rejects.toThrow(/Sharing changed/);
});

it('rejects an approval replay and a changed organization or terms without overwriting previous copy instructions', async () => {
  const { config, consent, gate } = await services(vi.fn<typeof fetch>());
  const audit = gate.providers!.workos!;
  audit.commitment = 'isolated-route';
  const current = () => consent.list().find((c) => c.purpose === 'audit')!;
  const approve = (approval: string | undefined) => consent.decide('audit', true, 1, approval);
  const first = current().approval;
  approve(first);
  consent.decide('audit', false, 1);
  expect(() => approve(first)).toThrow(/disclosure changed/);
  approve(current().approval);
  const old = current().approval;
  config.HERSPACE_WORKOS_ORG_ID = 'org_different';
  expect(current()).toMatchObject({ enabled: false, reviewRequired: true });
  expect(() => approve(old)).toThrow(/disclosure changed/);
  approve(current().approval);
  const original = current().approval;
  audit.removal = 'Revised removal process';
  expect(current()).toMatchObject({ enabled: false, reviewRequired: true });
  expect(() => approve(original)).toThrow(/disclosure changed/);
  expect(consent.history('audit').grants.every((g) => g.terms?.removal === 'Fixture cleanup')).toBe(
    true,
  );
  expect(JSON.stringify(consent.history('audit'))).not.toMatch(/org_different|isolated-route/);
});
