import { reviewEvidence } from '../src/vault/review.js';
import { generateKeyPairSync, sign } from 'node:crypto';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { contextFor } from '../src/agent/context.js';
import { loadConfig } from '../src/config.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { CompanionModel } from '../src/connectors/llm.js';
import { WorkOSAccess } from '../src/connectors/workos.js';
import { evaluateClinicalSafety } from '../src/domain/safety.js';
import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { liveSettings, now, profile, log, record } from './fixtures.js';

let db: ReturnType<typeof openDatabase>;
const date = new Date(now);
beforeEach(() => {
  db = openDatabase(':memory:');
  const store = repositories(db);
  store.profiles.create(profile);
  store.logs.create(log);
  store.records.create(record);
});
afterEach(() => db.close());

it.each([
  ['anthropic', '/v1/messages'],
  ['openai', '/v1/chat/completions'],
  ['openrouter', '/api/v1/chat/completions'],
  ['google-gemini', '/v1beta/models/example-model:generateContent'],
])(
  'uses the %s gateway for structured response generation and ignores unapproved content',
  async (provider, path) => {
    const choice = JSON.stringify({ opening: 'worried', focus: 'care', activityId: 'slow-breath' });
    const modelName = provider === 'openrouter' ? 'approved/example-model' : 'example-model';
    const confirmed = { id: 'response_id', model: modelName };
    const json =
      provider === 'anthropic'
        ? {
            ...confirmed,
            type: 'message',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: choice }],
          }
        : provider === 'google-gemini'
          ? {
              responseId: 'response_id',
              modelVersion: modelName,
              candidates: [
                { finishReason: 'STOP', content: { role: 'model', parts: [{ text: choice }] } },
              ],
            }
          : {
              ...confirmed,
              ...(provider === 'openrouter' ? { provider: 'Approved' } : {}),
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: choice } }],
            };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(json))
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: 'You have an illness. Take 400 mg.' } }] }),
      );
    const model = new CompanionModel(
      new SpritesConnectorClient(
        loadConfig({
          ...liveSettings,
          HERSPACE_LLM_PROVIDER: provider,
          HERSPACE_LLM_MODEL: modelName,
          HERSPACE_LLM_DOWNSTREAM: provider === 'openrouter' ? 'approved' : undefined,
        }),
        db,
        fetchImpl,
      ),
    );
    const store = repositories(db);
    expect(contextFor(store, profile, date).records[0]?.biomarkers_json).toEqual([]);
    reviewEvidence(
      store,
      record,
      date,
      {
        sourceVersion: 1,
        decisions: record.biomarkers_json.map((_, index) => ({ action: 'confirm', index })),
      },
      '1',
    );
    const input = {
      text: 'I’m worried about cramps',
      context: contextFor(repositories(db), profile, date),
      memories: [
        {
          kind: 'relief_outcome' as const,
          id: 'abc',
          score: 0.7,
          snippet: 'Gentle movement',
          recordedDate: '2026-10-10',
        },
      ],
      safety: evaluateClinicalSafety({ mode: 'cycle' }),
    };
    const answer = await model.reply(input);
    expect(answer.assistance.kind).toBe('assisted');
    expect(answer.text).toContain('weighing on you');
    expect(answer.activities[0]?.id).toBe('slow-breath');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('http://sprite.internal/v1/gateway/' + provider + '/model-example' + path);
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    for (const term of [
      'menstrual',
      'lower_back_pain',
      'Ferritin',
      'Gentle movement',
      'Never diagnose',
      'slow-breath',
    ])
      expect(init?.body).toContain(term);
    expect((await model.reply(input)).text).not.toMatch(/illness|400 mg/);
  },
);

it('checks the signed owner session, application, organization and expiry before granting private access', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const config = loadConfig({
    ...liveSettings,
    HERSPACE_WORKOS_CONN_ID: 'access',
    HERSPACE_WORKOS_ORG_ID: 'org_test',
    HERSPACE_WORKOS_CLIENT_ID: 'client_test',
    HERSPACE_WORKOS_USER_ID: 'owner',
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'public' }] }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  const access = new WorkOSAccess(new SpritesConnectorClient(config, db, fetchImpl));
  const json = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const session = (overrides: object = {}) => {
    const header = json({ kid: 'public', alg: 'RS256' });
    const payload = json({
      iss: 'https://api.workos.com/user_management/client_test',
      sub: 'owner',
      client_id: 'client_test',
      org_id: 'org_test',
      exp: date.getTime() / 1000 + 300,
      ...overrides,
    });
    const unsigned = header + '.' + payload;
    return (
      unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')
    );
  };
  expect(await access.authorized(undefined, date)).toBe(false);
  expect(await access.authorized(session(), date)).toBe(true);
  for (const other of [
    { sub: 'different' },
    { org_id: 'elsewhere' },
    { exp: 1 },
    { client_id: 'other' },
    { iss: 'other' },
  ])
    expect(await access.authorized(session(other), date)).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await access.audit('mode.switched', date);
  const [url, init] = fetchImpl.mock.calls[1]!;
  expect(url).toBe('http://sprite.internal/v1/gateway/custom_api/access/audit_logs/events');
  expect(JSON.parse(String(init?.body))).toMatchObject({
    organization_id: 'org_test',
    event: { action: 'mode.switched', actor: { id: 'owner' } },
  });
  expect(String(init?.body)).not.toMatch(/symptom|Ferritin|pregnancy|cycle|transcript/);
});
