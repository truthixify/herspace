import { get as httpGet, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CompanionModel } from '../src/connectors/llm.js';
import { vi, afterEach, beforeEach, it, expect, describe } from 'vitest';
import { z } from 'zod';
import { openDatabase } from '../src/storage/db.js';
import { repositories, schemas } from '../src/storage/repositories.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server/app.js';
import { sampleRecordPdf } from '../src/vault/pdf.js';
import { evaluateClinicalSafety } from '../src/domain/safety-rules.js';
import { now } from './fixtures.js';

let db: ReturnType<typeof openDatabase>, app: ReturnType<typeof createApp>;
let origin: string, cookie: string, dir: string, at: Date;
let env: NodeJS.ProcessEnv;

async function start() {
  db = openDatabase(join(dir, 'private.db'));
  app = createApp({ db, config: loadConfig(env), clock: () => at, env, webRoot: dir });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  if (typeof address !== 'object' || !address) throw new Error('Missing address');
  origin = 'http://127.0.0.1:' + address.port;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'herspace-api-'));
  at = new Date(now);
  cookie = '';
  env = { HERSPACE_DB_PATH: join(dir, 'private.db') };
  await start();
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true });
});
async function restart() {
  await app.close();
  db.close();
  await start();
}

async function request(path: string, body?: object, method = body ? 'POST' : 'GET', status = 200) {
  const multipart = body instanceof FormData;
  const res = await fetch(origin + '/api/' + path, {
    method,
    headers: {
      cookie,
      'x-herspace-client': 'web-0.1',
      ...(body && !multipart ? { 'content-type': 'application/json' } : {}),
    },
    body: multipart ? body : body ? JSON.stringify(body) : undefined,
  });
  const next = res.headers.get('set-cookie');
  if (next) cookie = next.split(';')[0]!;
  const data: unknown = await res.json();
  expect(res.status, JSON.stringify(data).slice(0, 100)).toBe(status);
  return data;
}

const stateSchema = z.object({
  profile: schemas.profile,
  cycle: z.object({ cycleDay: z.number(), phase: z.string() }).nullable(),
  pregnancy: z.object({ gestationalWeeks: z.number(), remainderDays: z.number() }).nullable(),
  reminders: z.array(schemas.reminders),
  care: z.array(z.object({ id: z.string(), pregnancySafe: z.boolean() })),
  records: z.array(
    z.object({
      id: z.string(),
      record_kind: z.string(),
      biomarkers_json: z.array(z.object({ name: z.string() })),
    }),
  ),
  todayLog: schemas.daily_logs.nullable(),
  recentSessions: z.array(schemas.relief_sessions),
  conversations: z.array(schemas.conversations),
});
const state = async () => stateSchema.parse(await request('state'));
const persona = async (persona: string) =>
  stateSchema.parse(await request('demo/load-persona', { persona }));
const turn = z.object({
  transcript: z.string(),
  replyText: z.string(),
  safetyLevel: z.string(),
  audioBase64: z.string().nullable(),
  memoryCitations: z.array(z.object({ kind: z.string(), snippet: z.string() })),
  recordCitations: z.array(z.object({ filename: z.string() })),
  suggestedActivities: z.array(z.object({ id: z.string(), pregnancySafe: z.boolean() })),
});

describe('HTTP service', () => {
  it('uses the device rules before provider work and accepts only upward severity changes', async () => {
    await state();
    const store = repositories(db);
    const before = store.traces.list().length;
    for (const text of [
      'Recent birth? I gave birth two weeks ago. I have vision changes',
      'Severe headache postpartum',
      'I might kill myself',
      'I am pregnant and spotting',
      'I am soaking through pads',
    ]) {
      const expected = evaluateClinicalSafety({ mode: 'cycle', text });
      expect(expected.level, text).toBe('urgent');
      expect(await request('companion/chat', { text, minimumLevel: 'normal' })).toMatchObject({
        safety: expected,
        audioBase64: null,
        suggestedActivities: [],
        memoryCitations: [],
        memorySynced: false,
      });
    }
    expect(
      await request('companion/chat', { text: 'I have a new concern', minimumLevel: 'urgent' }),
    ).toMatchObject({ safetyLevel: 'urgent', audioBase64: null });
    const result = await request('logs', {
      currentOrRecentPregnancy: true,
      symptoms: ['vision_changes'],
      pain_level: 7,
    });
    expect(result).toMatchObject({ safetyLevel: 'urgent', memorySynced: false });
    expect(store.traces.list()).toHaveLength(before);
    await request('cron/tick', {});
    expect(store.reminders.list({ profile_id: 'amara', kind: 'relief_checkin' })).toEqual([]);
    const voice = new FormData();
    voice.set('audio', new Blob(['voice'], { type: 'audio/webm' }), 'speech.webm');
    voice.set('previewTranscript', 'I am pregnant and my baby is moving less');
    const count = store.traces.list().length;
    expect(await request('companion/voice', voice)).toMatchObject({
      safetyLevel: 'urgent',
      audioBase64: null,
      memorySynced: false,
    });
    expect(store.traces.list()).toHaveLength(count + 1);
    expect(store.traces.list()[0]?.gateway_path).toContain('/listen');
  });

  it('checks a final reply before synthesis, memory storage or displaying activities', async () => {
    await state();
    const spy = vi.spyOn(CompanionModel.prototype, 'reply').mockResolvedValueOnce({
      text: 'I have sudden severe abdominal pain',
      activities: [],
      assistance: { kind: 'invalid' },
      proof: undefined,
      usedMemory: 'unconfirmed',
      usedRecord: 'unconfirmed',
    });
    const calls = repositories(db).traces.list({ provider: 'deepgram' }).length;
    try {
      expect(await request('companion/chat', { text: 'Can we write a note?' })).toMatchObject({
        safetyLevel: 'urgent',
        audioBase64: null,
        memorySynced: false,
        memoryCitations: [],
        recordCitations: [],
        suggestedActivities: [],
        replyText: expect.stringContaining('emergency services'),
      });
      expect(spy).toHaveBeenCalledOnce();
      expect(repositories(db).traces.list({ provider: 'deepgram' })).toHaveLength(calls);
    } finally {
      spy.mockRestore();
    }
  });

  it('serves the app fallback, typed health and state, and an honest environment audit', async () => {
    writeFileSync(join(dir, 'index.html'), '<main>Home</main>');
    expect(await (await fetch(origin + '/friend')).text()).toContain('Home');
    expect((await fetch(origin + '/private.db')).status).toBe(404);
    expect(await request('health')).toEqual({ ok: true, mode: 'preview' });
    const initial = await state();
    expect(initial.profile.display_name).toBe('Amara');
    expect(initial.cycle).toMatchObject({ cycleDay: 2, phase: 'menstrual' });
    expect(initial.records[0]?.biomarkers_json.map((b) => b.name)).toContain('Ferritin');
    expect(initial.reminders[0]?.kind).toBe('hydration');
    expect(await request('sprite/inspect')).toMatchObject({
      zeroKeysVerified: true,
      dbPath: env.HERSPACE_DB_PATH,
      spriteHost: expect.any(String),
      mode: 'preview',
      counts: { cycle_periods: 4 },
      connector_traces: expect.arrayContaining([
        expect.objectContaining({ outcome: 'preview_mock' }),
      ]),
    });
    env.DEEPGRAM_API_KEY = 'synthetic';
    const audit = await request('sprite/inspect');
    expect(audit).toMatchObject({ zeroKeysVerified: false, leakedKeyNames: ['DEEPGRAM_API_KEY'] });
    expect(JSON.stringify(audit)).not.toContain('synthetic');
    expect(await request('sprite/verify-box-guard', {})).toMatchObject({
      verified: false,
      blocked: true,
      outcome: 'preview_mock',
    });
    await request('missing', undefined, 'GET', 404);
    await request('profile', { mode: 'invalid' }, 'PATCH', 400);
  });

  it('serves text and multipart voice with citations and saves history through a restart', async () => {
    const text = turn.parse(
      await request('companion/chat', { text: 'My lower back cramps hurt. Pain 7/10.' }),
    );
    expect(text.safetyLevel).toBe('normal');
    expect(text.audioBase64).toBeTruthy();
    expect(
      text.memoryCitations.some((c) => c.kind === 'relief_outcome' && c.snippet.includes('7 to 3')),
    ).toBe(true);
    expect(text.recordCitations[0]?.filename).toMatch(/blood panel/);
    expect(text.suggestedActivities.length).toBeGreaterThan(0);
    expect(text.replyText).toContain('7 to 3');
    const form = new FormData();
    form.set(
      'audio',
      new Blob([new Uint8Array(Buffer.from(text.audioBase64!, 'base64'))], { type: 'audio/wav' }),
      'example.wav',
    );
    const voice = turn.parse(await request('companion/voice', form));
    expect(voice.transcript).toMatch(/cramps/);
    expect(voice.memoryCitations.length).toBeGreaterThan(0);
    expect(voice.recordCitations).toEqual(text.recordCitations);
    expect(voice.suggestedActivities.length).toBeGreaterThan(0);
    expect(Buffer.from(voice.audioBase64!, 'base64').toString('ascii', 0, 4)).toBe('RIFF');
    expect(repositories(db).reminders.list({ kind: 'relief_checkin' })[0]?.due_at).toBe(
      '2026-12-28T14:00:00.000Z',
    );
    await restart();
    expect((await state()).conversations.map((c) => c.input_mode)).toEqual(['text', 'voice']);
  });

  it('answers cycle length and visit prompts using the selected profile', async () => {
    const calendar = turn.parse(await request('companion/chat', { text: 'How long is my cycle?' }));
    expect(calendar.replyText).toMatch(/day 2.*28-day cycle/);
    expect(calendar.suggestedActivities).toHaveLength(0);
    await persona('nadia');
    const dashboard = z
      .object({ pregnancy: z.object({ milestone: z.object({ question: z.string() }) }) })
      .parse(await request('state'));
    const visit = turn.parse(
      await request('companion/chat', { text: 'What can I ask at my next visit?' }),
    );
    expect(visit.replyText).toContain(dashboard.pregnancy.milestone.question);
    expect(visit.suggestedActivities).toHaveLength(0);
  });

  it('switches isolated personas, suppresses unsafe actions and escalates immediately even without a model', async () => {
    const amara = await state();
    const nadia = await persona('nadia');
    expect(nadia.profile.mode).toBe('pregnancy');
    expect(nadia.pregnancy).toEqual({ gestationalWeeks: 18, remainderDays: 3 });
    expect(nadia.records[0]?.record_kind).toBe('ultrasound');
    expect(nadia.reminders[0]?.kind).toBe('prenatal_vitamin');
    expect(nadia.care.every((a) => a.pregnancySafe)).toBe(true);
    expect(await request('relief/catalog')).toMatchObject({
      activities: expect.arrayContaining([expect.objectContaining({ id: 'side-rest' })]),
    });
    await request(
      'relief/sessions',
      { action: 'start', activity_id: 'heat-wrap', pain_before: 4 },
      'POST',
      400,
    );
    const prior = repositories(db).traces.list().length;
    const urgent = turn.parse(
      await request('companion/chat', { text: 'Sudden severe headache and blurry vision' }),
    );
    expect(urgent).toMatchObject({
      safetyLevel: 'urgent',
      suggestedActivities: [],
      memoryCitations: [],
      recordCitations: [],
      audioBase64: null,
    });
    expect(urgent.replyText).toMatch(/OB-GYN.*immediately/);
    expect(repositories(db).traces.list()).toHaveLength(prior);
    const voice = new FormData();
    voice.set(
      'audio',
      new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }),
      'example.webm',
    );
    voice.set('previewTranscript', 'My baby has stopped moving.');
    expect(await request('companion/voice', voice)).toMatchObject({
      safetyLevel: 'urgent',
      suggestedActivities: [],
      audioBase64: null,
    });
    const result = await request('logs', {
      symptoms: ['reduced_fetal_movement'],
      pain_level: 8,
      fetal_kicks: 0,
    });
    expect(result).toMatchObject({ safetyLevel: 'urgent', memorySynced: false });
    expect((await state()).conversations.at(-1)?.safety_level).toBe('urgent');
    expect((await persona('amara')).conversations).toEqual(amara.conversations);
    await request(
      'reminders/' + encodeURIComponent(nadia.reminders[0]!.id) + '/ack',
      {},
      'POST',
      404,
    );
  });

  it('updates cycle dates, logs, mode and outcomes with strict validation', async () => {
    await state();
    expect(
      await request('periods', { start_date: '2026-12-28', flow_intensity: 'heavy' }),
    ).toMatchObject({ cycle: { cycleDay: 1 } });
    await request('periods', { start_date: '2026-12-29', flow_intensity: 'heavy' }, 'POST', 400);
    await request('logs', { pain_level: 11 }, 'POST', 400);
    expect(
      await request('logs', {
        mood: 'sensitive',
        pain_level: 6,
        symptoms: ['cramps'],
        sleep_hours: 6.5,
        energy_level: 2,
        hydration_glasses: 4,
      }),
    ).toMatchObject({ safetyLevel: 'normal', memorySynced: true });
    expect((await state()).todayLog).toMatchObject({ pain_level: 6, symptoms_json: ['cramps'] });
    const { session } = z.object({ session: schemas.relief_sessions }).parse(
      await request('relief/sessions', {
        action: 'start',
        activity_id: 'slow-breath',
        pain_before: 6,
      }),
    );
    at = new Date('2026-12-28T12:01:00.000Z');
    const finish = { action: 'complete', id: session.id, pain_after: 2, helped: 1 };
    expect(await request('relief/sessions', finish)).toMatchObject({
      memorySynced: true,
      session: { pain_before: 6, pain_after: 2, helped: 1 },
    });
    await request('relief/sessions', finish, 'POST', 409);
    await request('profile', { mode: 'pregnancy', due_date: '2027-05-28' }, 'PATCH');
    await restart();
    const updated = await state();
    expect(updated.pregnancy?.gestationalWeeks).toBe(18);
    expect(updated.recentSessions[0]?.pain_after).toBe(2);
    await request('profile', { mode: 'cycle' }, 'PATCH');
    expect((await state()).cycle?.cycleDay).toBe(1);
  });

  it('counts individual movements without clearing the latest check-in', async () => {
    await persona('nadia');
    await request('logs', { mood: 'calm', pain_level: 3, symptoms: ['lower_back_pain'] });
    await request('logs', { fetal_kicks: 1 });
    await request('logs', { fetal_kicks: 1 });
    expect(await request('state')).toMatchObject({
      kicksToday: 2,
      todayLog: { mood: 'calm', pain_level: 3, symptoms_json: ['lower_back_pain'] },
    });
    await request('logs', { fetal_kicks: 1, energy_level: 4 });
    expect(await request('state')).toMatchObject({ kicksToday: 3, todayLog: { energy_level: 4 } });
  });

  it('shows extracted record text only to the current profile and keeps a single brief per PDF and Markdown pair', async () => {
    const doc = (await state()).records[0]!;
    const path = 'vault/records?id=' + doc.id;
    expect(await request(path)).toMatchObject({ text: expect.stringContaining('Ferritin') });
    const brief = z
      .object({ record: schemas.medical_records, markdown: z.string() })
      .parse(await request('vault/visit-brief', {}));
    expect(await request('vault/sync', {})).toMatchObject({ count: 2 });
    expect((await state()).records.filter((r) => r.record_kind === 'visit_brief')).toHaveLength(1);
    expect(await request('vault/records?id=' + brief.record.id)).toEqual({ text: brief.markdown });
    expect(repositories(db).records.get(brief.record.id)?.pinecone_synced).toBe(0);
    await persona('nadia');
    await request(path, undefined, 'GET', 404);
    await request('vault/records?id=' + brief.record.id, undefined, 'GET', 404);
  });

  it('syncs, uploads, indexes and generates a readable brief', async () => {
    expect(await request('vault/sync', {})).toMatchObject({ count: 1 });
    const form = new FormData();
    form.set(
      'file',
      new Blob([new Uint8Array(await sampleRecordPdf('ultrasound'))], { type: 'application/pdf' }),
      'scan.pdf',
    );
    expect(await request('vault/upload', form)).toMatchObject({
      record: { record_kind: 'ultrasound', pinecone_synced: 1 },
    });
    const brief = z
      .object({ pdfBase64: z.string(), markdown: z.string() })
      .parse(await request('vault/visit-brief', {}));
    expect(Buffer.from(brief.pdfBase64, 'base64').toString('ascii', 0, 5)).toBe('%PDF-');
    expect(brief.markdown).toContain('Ferritin');
    expect(await request('vault/records')).toMatchObject({
      records: expect.arrayContaining([expect.objectContaining({ record_kind: 'visit_brief' })]),
    });
  });

  it('emits a live SSE event, handles snooze and acknowledgement, and detaches on close', async () => {
    const { reminders } = await state();
    const path = 'reminders/' + encodeURIComponent(reminders[0]!.id) + '/ack';
    expect(await request(path, { snoozeMinutes: 5 })).toMatchObject({ status: 'snoozed' });
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      httpGet(origin + '/api/events', { agent: false }, resolve).on('error', reject);
    });
    expect(res.headers['content-type']).toContain('text/event-stream');
    res.setEncoding('utf8');
    const reader = res[Symbol.asyncIterator]();
    const frameText = async () => String((await reader.next()).value);
    expect(await frameText()).toContain('connected');
    expect(app.events.size).toBe(1);
    at = new Date('2026-12-28T12:05:00.000Z');
    expect(await request('cron/tick', {})).toMatchObject({
      delivered: [expect.objectContaining({ kind: 'hydration' })],
    });
    const frame = await frameText();
    expect(frame).toContain('event: reminder_due');
    expect(frame).toContain(reminders[0]!.id);
    expect(await request('cron/tick', {})).toEqual({ delivered: [] });
    expect(await request(path, {})).toMatchObject({ status: 'acknowledged' });
    expect((await state()).reminders).toHaveLength(0);
    await request('cron/tick', { simulate: true });
    expect(await frameText()).toContain('gentle_checkin');
    res.destroy();
    await expect.poll(() => app.events.size).toBe(0);
  });
  it('keeps demo data out of personal profiles', async () => {
    env.HERSPACE_DEMO_MODE = 'false';
    await restart();
    const owner = await state();
    expect(owner.profile.id).toBe('owner');
    expect(owner.cycle).toBeNull();
    expect(owner.records).toEqual([]);
    await request('demo/load-persona', { persona: 'amara' }, 'POST', 403);
    await request('cron/tick', { simulate: true }, 'POST', 403);
  });
});
