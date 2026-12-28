import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { extractText } from 'unpdf';
import { it, afterEach, expect, vi } from 'vitest';
import { accessFixture } from './access-fixture.js';
import { now } from './fixtures.js';
import { openDatabase } from '../src/storage/db.js';
import { BoxVaultClient } from '../src/connectors/box.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { sampleRecordPdf } from '../src/vault/pdf.js';
import { EventBus } from '../src/domain/events.js';
import { runSchedulerTick } from '../src/domain/scheduler.js';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const entry = z.object({
  id: z.string(),
  kind: z.string(),
  revision: z.number(),
  localDate: z.string(),
  occurredAt: z.string(),
  timeZone: z.string(),
  episodeId: z.string().nullable(),
  origin: z.string(),
  value: z.record(z.string(), z.unknown()),
  units: z.record(z.string(), z.string()),
  reviewStatus: z.string(),
  recordUrl: z.string().nullable(),
});
const page = z.object({
  items: z.array(entry),
  nextCursor: z.string().nullable(),
  days: z.array(z.object({ date: z.string(), count: z.number() })),
});
const saved = z.object({ receipt: z.object({ entryId: z.uuid() }) });
const brief = z.object({
  record: z.object({ id: z.uuid(), filename: z.string() }),
  destination: z.string(),
  markdown: z.string(),
  pdfBase64: z.string(),
});
async function setup() {
  const app = await accessFixture();
  cleanup.push(app.close);
  const client = await app.client().pair();
  await client.request('profile', { timezone: 'UTC' }, 200, 'PATCH');
  const db = openDatabase(join(app.directory, 'spaces', client.scope + '.db'));
  cleanup.push(() => db.close());
  const send = (path: string, fields: object, code = 200, id: string = randomUUID()) =>
    client.request(
      path,
      { timeZone: 'UTC', occurredAt: now, clientEventId: id, origin: 'ios', ...fields },
      code,
      'POST',
      { 'idempotency-key': id },
    );
  const get = async (query = '') => page.parse(await client.request('history' + query));
  const change = (kind: string, id: string, revision: number, data: object | null, status = 200) =>
    client.request(
      'history/' + kind + '/' + id,
      data ?? { confirm: true },
      status,
      data ? 'PATCH' : 'DELETE',
      { 'if-match': '"' + revision + '"' },
    );
  const preview = async () => brief.parse(await client.request('vault/visit-brief', {}));
  const share = (previewId: string, status = 200) =>
    client.request('vault/visit-brief', { previewId, saveToBox: true }, status);
  const grant = (name: string, granted = true) =>
    client.request('consents/' + name, { version: 1, granted }, 200, 'PUT');
  return { app, client, db, send, get, change, preview, share, grant };
}

it('pages equal timestamps with a stable tie-breaker and scopes calendar days, cursors, corrections and removal to one owner', async () => {
  const { app, client, send, get } = await setup();
  const ids = [];
  for (let i = 0; i < 13; i++)
    ids.push(saved.parse(await send('logs', { hydration_glasses: i })).receipt.entryId);
  const late = saved.parse(
    await send('logs', {
      timeZone: 'Pacific/Honolulu',
      occurredAt: '2026-12-28T05:00:00Z',
      sleep_hours: 7,
    }),
  ).receipt.entryId;
  const before = await get('?from=2026-12-27&to=2026-12-27');
  expect(before.items).toMatchObject([
    {
      id: late,
      localDate: '2026-12-27',
      origin: 'ios',
      timeZone: 'Pacific/Honolulu',
      units: { sleep_hours: 'hours' },
      value: { sleep_hours: 7 },
    },
  ]);
  const param = '?from=2026-12-28&kind=log&limit=4';
  let next = await get(param);
  expect(next.days).toEqual([{ date: '2026-12-28', count: 13 }]);
  const key = next.nextCursor!;
  const collected = next.items.map((i) => i.id);
  await send('logs', { symptoms: ['cravings'] });
  while (next.nextCursor) {
    next = await get(param + '&cursor=' + next.nextCursor);
    collected.push(...next.items.map((i) => i.id));
  }
  expect(collected).toEqual(ids.sort().reverse());
  const other = await app.client().pair('Other', 'june');
  expect(page.parse(await other.request('history')).items).toEqual([]);
  await other.request('history' + param + '&cursor=' + key, undefined, 400);
  await client.request('history?cursor=' + key, undefined, 400);
  expect(await client.request('history/log/' + late)).toMatchObject({
    id: late,
    kind: 'log',
    revision: 1,
  });
  await other.request('history/log/' + late, undefined, 404);
  await client.request('history/period/' + late, undefined, 404);
  await client.request('history?cursor=bad', undefined, 400);
  await client.request('history?from=2026-12-28&to=2026-12-01', undefined, 422);
  await client.request('history/log/' + late, { log_date: '2026-12-27' }, 412, 'PATCH');
  await other.request('history/log/' + late, { log_date: '2026-12-27' }, 404, 'PATCH', {
    'if-match': '1',
  });
  await other.request('history/log/' + late, { confirm: true }, 404, 'DELETE', { 'if-match': '1' });
  await client.request('history/log/' + late, {}, 400, 'DELETE', { 'if-match': '1' });
});
it('updates a period, predictions, upcoming reminders and future briefs, keeping the previous preview unchanged', async () => {
  const { db, client, app, send, change, get, preview, share, grant } = await setup();
  const period = { start_date: '2026-12-01', flow_intensity: 'medium' };
  const id = saved.parse(await send('periods', period, 200, 'period-input')).receipt.entryId;
  runSchedulerTick(app.clock(), db, new EventBus(), 'owner');
  expect(await client.request('state')).toMatchObject({
    cycle: { cycleDay: 28, nextPeriodDate: '2026-12-29' },
    reminders: expect.arrayContaining([expect.objectContaining({ kind: 'period_upcoming' })]),
  });
  const first = await preview();
  expect(first.markdown).toContain('2026-12-29');
  const updated = await change('period', id, 1, { start_date: '2026-12-16' });
  expect(updated).toMatchObject({
    item: { revision: 2, localDate: '2026-12-16' },
    state: {
      cycle: { cycleDay: 13, nextPeriodDate: '2027-01-13' },
      records: [{ id: first.record.id, outdated: true }],
    },
  });
  expect(
    z
      .object({ state: z.object({ reminders: z.array(z.object({ kind: z.string() })) }) })
      .parse(updated)
      .state.reminders.map((r) => r.kind),
  ).not.toContain('period_upcoming');
  await change('period', id, 1, { start_date: '2026-12-23' }, 412);
  await change('period', id, 2, { start_date: '2026-12-30' }, 422);
  await change('period', id, 2, { profile_id: 'other' }, 400);
  await send('periods', period, 409, 'period-input');
  expect((await get('?kind=period')).items).toMatchObject([
    { localDate: '2026-12-16', revision: 2 },
  ]);
  expect((await preview()).markdown).toContain('2027-01-13');
  expect(await client.request('vault/records?id=' + first.record.id)).toEqual({
    text: first.markdown,
  });
  await grant('box');
  await share(first.record.id, 409);
  expect(await change('period', id, 2, null)).toMatchObject({
    removed: true,
    state: { cycle: null },
  });
  expect(db.prepare('SELECT * FROM entry_versions WHERE source_id=?').all(id)).toEqual([]);
  await send('periods', period, 409, 'period-input');
});
it('keeps movement corrections in the same pregnancy across pauses and future pregnancies', async () => {
  const { send, client, change, preview, get } = await setup();
  const start = async () =>
    z.object({ episodeId: z.uuid() }).parse(await send('pregnancies', { lmpDate: '2026-08-21' }))
      .episodeId;
  const first = await start();
  const movement = saved.parse(await send('logs', { episodeId: first, fetal_kicks: 2 })).receipt
    .entryId;
  expect((await preview()).markdown).toContain('Recorded movements: 2');
  expect(await change('movement', movement, 1, { fetal_kicks: 4 })).toMatchObject({
    state: { kicksToday: 4 },
    item: { episodeId: first, revision: 2 },
  });
  expect((await preview()).markdown).toContain('Recorded movements: 4');
  await client.request('pregnancies/' + first, { action: 'end' }, 200, 'PATCH', {
    'if-match': '1',
  });
  const second = await start();
  const other = saved.parse(await send('logs', { episodeId: second, fetal_kicks: 1 })).receipt
    .entryId;
  await change('movement', other, 1, { episodeId: first }, 400);
  expect(await change('movement', other, 1, { fetal_kicks: 3 })).toMatchObject({
    state: { kicksToday: 3 },
  });
  expect((await preview()).markdown).toContain('Recorded movements: 3');
  expect((await get('?kind=movement&episodeId=' + first)).items).toMatchObject([
    { id: movement, value: { fetal_kicks: 4 } },
  ]);
  expect(await change('movement', other, 2, null)).toMatchObject({ state: { kicksToday: 0 } });
  expect((await get('?kind=movement&episodeId=' + second)).items).toEqual([]);
  expect((await preview()).markdown).toContain('No movement counts recorded.');
});
it('rechecks safety after corrections, retires reminders and citations, and suppresses stale memory results', async () => {
  const { send, change, get, db, client, grant, app } = await setup();
  await grant('memory');
  const id = saved.parse(
    await send(
      'logs',
      { pain_level: 7, symptoms: ['cramps'], free_text: 'warm lavender blanket' },
      200,
      'original-log',
    ),
  ).receipt.entryId;
  const recall = () => client.request('companion/chat', { text: 'lavender cramps' });
  expect(await recall()).toMatchObject({
    memoryCitations: expect.arrayContaining([expect.objectContaining({ id })]),
  });
  expect(db.prepare("SELECT count(*) n FROM reminders WHERE status='scheduled'").get()?.n).toBe(1);
  expect(
    await change('log', id, 1, {
      pain_level: 4,
      symptoms: ['fatigue'],
      free_text: 'cool cotton pillow',
    }),
  ).toMatchObject({
    memoryStatus: 'complete',
    item: { revision: 2, units: { pain_level: '/10' } },
  });
  expect(db.prepare("SELECT count(*) n FROM reminders WHERE status='scheduled'").get()?.n).toBe(0);
  expect(JSON.stringify((await get('?kind=conversation')).items)).not.toContain(id);
  expect(
    db.prepare('SELECT revision FROM memory_sources WHERE source_id=?').get(id)?.revision,
  ).toBe(2);
  const updated = await change('log', id, 2, { symptoms: ['chest_pain'], pain_level: 8 });
  expect(updated).toMatchObject({ safety: { level: 'urgent' }, memoryStatus: 'off' });
  expect(db.prepare('SELECT * FROM memory_sources WHERE source_id=?').get(id)).toBeUndefined();
  await client.request('companion/chat', { text: 'lavender cramps' }, 409);
  const { safetyNotice } = z
    .object({ safetyNotice: z.object({ id: z.uuid() }) })
    .parse(await client.request('state'));
  expect(await client.request('safety/read', { id: safetyNotice.id })).toMatchObject({
    read: true,
    id: safetyNotice.id,
  });
  expect(JSON.stringify(await recall())).not.toContain(id);
  expect((await get('?kind=log')).items).toHaveLength(1);
  await change('log', id, 3, null);
  expect(
    db.prepare('SELECT * FROM entry_sources WHERE source_id IN (?,?)').all(id, 'checkin-' + id),
  ).toEqual([]);
  expect(db.prepare('SELECT * FROM entry_versions WHERE source_id=?').all(id)).toEqual([]);
  await app.restart();
  await send(
    'logs',
    { pain_level: 7, symptoms: ['cramps'], free_text: 'warm lavender blanket' },
    409,
    'original-log',
  );
  expect((await get('?kind=log')).items).toEqual([]);
});
const reportResponse = z.object({
  records: z.array(
    z.object({
      id: z.uuid(),
      reviewStatus: z.string(),
      revision: z.number(),
      sourceVersion: z.number(),
    }),
  ),
});
async function documents() {
  const base = await setup();
  const { grant, client } = base;
  await grant('box');
  const sync = async () => reportResponse.parse(await client.request('vault/sync', {})).records;
  const report = (await sync())[0]!;
  const path = 'vault/records?id=' + report.id;
  const read = async () =>
    z
      .object({
        text: z.string(),
        revision: z.number(),
        sourceVersion: z.number(),
        extracted: z.array(z.object({ name: z.string(), unit: z.string(), flag: z.string() })),
      })
      .parse(await client.request(path));
  const original = await read();
  const decisions = original.extracted.map((row, index) =>
    row.name === 'Ferritin'
      ? {
          index,
          action: 'amend',
          result: { name: row.name, value: 19, unit: row.unit, flag: 'high' },
        }
      : { index, action: row.name === 'TSH' ? 'confirm' : 'exclude' },
  );
  const review = (revision: number, input: object, code = 200) =>
    client.request(
      'vault/records/' + report.id + '/review',
      { sourceVersion: 1, decisions, ...input },
      code,
      'POST',
      { 'if-match': '"' + revision + '"' },
    );
  return { ...base, report, sync, original, read, review, path, decisions };
}

it('preserves sources, uses only confirmed or amended results in provider requests and prints a one-page brief with reviewed flags', async () => {
  const { client, grant, get, preview, report, review, read, original, decisions, db } =
    await documents();
  expect(report).toMatchObject({ revision: 1, sourceVersion: 1, reviewStatus: 'pending' });
  expect(original.text).toContain('Ferritin');
  expect(await client.request('vault/records?id=' + report.id)).toMatchObject({
    sourceLines: expect.arrayContaining([expect.stringContaining('Ferritin')]),
  });
  expect((await get('?kind=report')).items).toMatchObject([
    {
      reviewStatus: 'pending',
      recordUrl: '\/api/vault/records?id=' + report.id,
      value: { biomarkers_json: [] },
    },
  ]);
  await grant('model');
  await grant('document-model');
  await grant('memory');
  await grant('document-memory');
  const requests = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  const chat = () => client.request('companion/chat', { text: 'What do the labs show?' });
  const prompts = () =>
    requests.mock.calls
      .filter(([r]) => r.provider === 'llm')
      .map(([r]) => String(r.body))
      .join(' ');
  expect(await chat()).toMatchObject({ recordCitations: [] });
  expect(prompts()).not.toMatch(/Ferritin|Hemoglobin/);
  expect((await preview()).markdown).not.toMatch(/Ferritin|Hemoglobin/);
  await review(1, { decisions: [decisions[0], decisions[0]] }, 422);
  await review(1, { sourceVersion: 2 }, 412);
  const amended = await review(1, { shareWithMemory: true, shareWithModel: true });
  expect(amended).toMatchObject({
    record: {
      revision: 2,
      reviewStatus: 'reviewed',
      pinecone_synced: 1,
      biomarkers_json: [
        { name: 'Ferritin', value: 19, unit: 'ng/mL', flag: 'high' },
        { name: 'TSH', flag: 'normal' },
      ],
    },
    memoryStatus: 'complete',
  });
  expect((await read()).text).toBe(original.text);
  expect(db.prepare('SELECT COUNT(*) n FROM report_extractions').get()?.n).toBe(1);
  await review(1, {}, 412);
  expect(await chat()).toMatchObject({
    safetyLevel: 'caution',
    recordCitations: expect.arrayContaining([expect.objectContaining({ id: report.id })]),
  });
  expect(prompts()).toContain('Ferritin');
  expect(await client.request('companion/chat', { text: 'When is my next period?' })).toMatchObject(
    { memoryCitations: [], recordCitations: [] },
  );
  expect(prompts()).not.toMatch(/Hemoglobin|11 ng\/mL/);
  const saved = await preview();
  const pdf = await extractText(Uint8Array.from(Buffer.from(saved.pdfBase64, 'base64')), {
    mergePages: true,
  });
  expect(pdf.totalPages).toBe(1);
  for (const text of [pdf.text, saved.markdown]) {
    expect(text).toContain('Ferritin 19 ng/mL (high)');
    expect(text).toContain('TSH 2.1 mIU/L (normal)');
    expect(text).not.toMatch(/Hemoglobin|11 ng\/mL/);
    expect(text).toMatch(/flagged results/);
  }
  expect(
    await review(2, { decisions: decisions.map(({ index }) => ({ action: 'exclude', index })) }),
  ).toMatchObject({ record: { reviewStatus: 'excluded', biomarkers_json: [], revision: 3 } });
  expect((await preview()).markdown).not.toMatch(/Ferritin|TSH|flagged results/);
  requests.mockClear();
  expect(await chat()).toMatchObject({ recordCitations: [] });
  expect(prompts()).not.toMatch(/Ferritin|Hemoglobin/);
  expect(
    db.prepare('SELECT outdated FROM brief_files WHERE source_id=?').get(saved.record.id)?.outdated,
  ).toBe(1);
});

it('requires a separate Box confirmation, uploads exactly the reviewed PDF once and rejects expired or foreign snapshots', async () => {
  const { client, grant, report, app, share, preview, review, change, sync } = await documents();
  await review(1, {});
  const upload = vi.spyOn(BoxVaultClient.prototype, 'uploadFile');
  await grant('box', false);
  const local = await preview();
  expect(local.destination).toBe('local');
  await share(local.record.id, 403);
  await grant('box');
  await client.request('vault/visit-brief', { saveToBox: true }, 422);
  await share(report.id, 404);
  expect(upload).not.toHaveBeenCalled();
  const other = await app.client().pair('Second', 'june');
  await other.request('consents/box', { granted: true, version: 1 }, 200, 'PUT');
  await other.request('vault/visit-brief', { saveToBox: true, previewId: local.record.id }, 404);
  const sent = brief.parse(await share(local.record.id));
  expect(sent).toEqual({ ...local, destination: 'box' });
  expect(brief.parse(await share(local.record.id))).toEqual(sent);
  expect(upload).toHaveBeenCalledTimes(2);
  expect(Buffer.from(upload.mock.calls[0]![0].bytes).toString('base64')).toBe(local.pdfBase64);
  expect(Buffer.from(upload.mock.calls[1]![0].bytes).toString()).toBe(local.markdown);
  await change('report', sent.record.id, 1, null);
  expect((await sync()).map((r) => r.id)).toEqual([report.id]);
  const updated = await preview();
  await review(2, {});
  await share(updated.record.id, 409);
  expect(upload).toHaveBeenCalledTimes(2);
});

it('versions changed PDF text and excludes removed Box sources even when a sync is already in flight or the app is reopened', async () => {
  const { app, client, db, report, read, review, change, sync, get, path } = await documents();
  await review(1, {});
  const otherPdf = Buffer.from(await sampleRecordPdf('ultrasound'));
  const download = vi
    .spyOn(BoxVaultClient.prototype, 'downloadFile')
    .mockResolvedValueOnce(otherPdf);
  expect(await sync()).toEqual([
    { id: report.id, reviewStatus: 'pending', revision: 3, sourceVersion: 2 },
  ]);
  await review(3, {}, 412);
  expect((await read()).text).toContain('Ultrasound');
  const versions = db
    .prepare('SELECT original_json FROM report_extractions ORDER BY version')
    .all();
  expect(versions).toHaveLength(2);
  expect(versions[0]?.original_json).toContain('Ferritin');
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<typeof otherPdf>();
  download.mockImplementationOnce(() => {
    started.resolve();
    return release.promise;
  });
  const flight = sync();
  await started.promise;
  try {
    await change('report', report.id, 3, null);
  } finally {
    release.resolve(otherPdf);
  }
  expect(await flight).toEqual([]);
  expect((await get('?kind=report')).items).toEqual([]);
  expect(db.prepare('SELECT * FROM report_extractions').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM report_reviews').all()).toEqual([]);
  await client.request(path, undefined, 404);
  await app.restart();
  download.mockClear();
  expect(await sync()).toEqual([]);
  expect(download).not.toHaveBeenCalled();
});

it('blocks a prompt from seeing withdrawn document grants, even when memory remains enabled', async () => {
  const { client, grant, review } = await documents();
  for (const name of ['memory', 'model', 'document-memory', 'document-model']) await grant(name);
  await review(1, { shareWithMemory: true, shareWithModel: false });
  const gateway = vi.spyOn(SpritesConnectorClient.prototype, 'request');
  const prompt = async () => {
    gateway.mockClear();
    await client.request('companion/chat', { text: 'What happened in my last blood panel?' });
    const payload = gateway.mock.calls.find(([r]) => r.provider === 'llm');
    expect(payload).toBeDefined();
    return String(payload![0].body);
  };
  expect(await prompt()).not.toMatch(/Ferritin/);
  await review(2, { shareWithModel: true });
  expect(await prompt()).toMatch(/Ferritin/);
  await grant('document-model', false);
  await grant('document-model');
  expect(await prompt()).not.toMatch(/Ferritin/);
});

it('recalculates helpful care after correction and accepts only one overlapping edit from two devices', async () => {
  const { client, app, change, send, preview, get } = await setup();
  const id = saved.parse(
    await send('relief/sessions', { action: 'start', activity_id: 'slow-breath', pain_before: 7 }),
  ).receipt.entryId;
  await send('relief/sessions', { action: 'complete', id, pain_after: 3, helped: 1 });
  expect((await preview()).markdown).toContain('pain 7 to 3');
  const other = await app.client().pair('Other phone', 'iris', true);
  const path = 'history/care/' + id;
  const both = await Promise.all([
    client.raw(path, { helped: 0 }, 'PATCH', { 'if-match': '"1"' }),
    other.raw(path, { helped: -1 }, 'PATCH', { 'if-match': '"1"' }),
  ]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 412]);
  for (const res of both) await res.json();
  expect((await preview()).markdown).not.toContain('pain 7 to 3');
  expect((await get('?kind=care')).items).toMatchObject([{ revision: 2 }]);
  await change('care', id, 2, { activity_id: 'heat-wrap' }, 400);
  expect(await change('care', id, 2, null)).toMatchObject({ state: { recentSessions: [] } });
  const turn = z
    .object({ id: z.uuid() })
    .parse(await client.request('companion/chat', { text: 'I would like to check in' }));
  await change('conversation', turn.id, 1, { transcript: 'rewrite' }, 422);
  await change('conversation', turn.id, 1, null);
  expect((await get('?kind=conversation')).items).toEqual([]);
});

it('does not reauthorize a removed source when an in-flight memory request returns', async () => {
  const { grant, send, db, get, change, client } = await setup();
  await grant('memory');
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const original = SpritesConnectorClient.prototype.request;
  vi.spyOn(SpritesConnectorClient.prototype, 'request').mockImplementationOnce(async function (
    this: SpritesConnectorClient,
    request,
  ) {
    start.resolve();
    await finish.promise;
    return original.call(this, request);
  });
  const entry = send('logs', { free_text: 'fictional mint tea' });
  await start.promise;
  const id = (await get('?kind=log')).items[0]!.id;
  try {
    expect(await change('log', id, 1, null)).toMatchObject({ removed: true, cleanup: 'pending' });
  } finally {
    finish.resolve();
  }
  expect(await entry).toMatchObject({ memorySynced: false, memoryStatus: 'cancelled' });
  expect(db.prepare('SELECT * FROM memory_sources WHERE source_id=?').get(id)).toBeUndefined();
  expect(
    db.prepare('SELECT status FROM derivative_cleanup WHERE source_id=?').get(id)?.status,
  ).toBe('pending');
  const chat = await client.request('companion/chat', { text: 'mint tea' });
  expect(JSON.stringify(chat)).not.toContain(id);
  expect(JSON.stringify(chat)).not.toContain('fictional mint');
});

it.each(['lost-pdf', 'missing-markdown', 'lost-markdown'])(
  'reconciles a %s response by content, finishing only the missing file',
  async (failure) => {
    const { client, preview, share, db, sync } = await documents();
    const local = await preview();
    const original = BoxVaultClient.prototype.uploadFile;
    const uploaded: string[] = [];
    let interrupted = false;
    vi.spyOn(BoxVaultClient.prototype, 'uploadFile').mockImplementation(async function (
      this: BoxVaultClient,
      input,
    ) {
      const target = failure === 'lost-pdf' ? 'application/pdf' : 'text/markdown';
      if (!interrupted && input.contentType === target) {
        interrupted = true;
        if (failure === 'missing-markdown') throw new Error('Simulated transfer failure');
        await original.call(this, input);
        uploaded.push(input.filename);
        throw new Error('Simulated lost response');
      }
      const result = await original.call(this, input);
      uploaded.push(input.filename);
      return result;
    });
    const early = await share(local.record.id);
    expect(early).toMatchObject({ destination: failure === 'lost-pdf' ? 'failed' : 'partial' });
    expect(
      await client.request('vault/records?id=' + local.record.id + '&includePdf=1'),
    ).toMatchObject({ text: local.markdown, pdfBase64: local.pdfBase64 });
    await sync();
    expect(db.prepare('SELECT COUNT(*) n FROM brief_files').get()?.n).toBe(1);
    expect(await share(local.record.id)).toMatchObject({
      destination: 'box',
      pdfBase64: local.pdfBase64,
    });
    expect(await share(local.record.id)).toMatchObject({ destination: 'box' });
    expect(uploaded).toHaveLength(2);
    expect(uploaded[0]!.replace(/\.pdf$/, '.md')).toEqual(uploaded[1]);
  },
);
it('stops a retry when a conflicting file is found in the visit folder', async () => {
  const { preview, share } = await documents();
  const local = await preview();
  const current = BoxVaultClient.prototype.listRecords;
  vi.spyOn(BoxVaultClient.prototype, 'listRecords').mockImplementation(async function (
    this: BoxVaultClient,
    id,
  ) {
    const files = await current.call(this, id);
    if (id === '3') files.push({ name: local.record.filename, id: '11', type: 'file' });
    return files;
  });
  const uploads = vi.spyOn(BoxVaultClient.prototype, 'uploadFile');
  await share(local.record.id, 409);
  expect(uploads).not.toHaveBeenCalled();
});
