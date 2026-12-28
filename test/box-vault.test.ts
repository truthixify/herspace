import { reviewEvidence } from '../src/vault/review.js';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { extractText } from 'unpdf';
import { loadConfig } from '../src/config.js';
import { BoxVaultClient, maxBoxUpload } from '../src/connectors/box.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { openDatabase } from '../src/storage/db.js';
import { repositories, type Store } from '../src/storage/repositories.js';
import { sampleRecordPdf } from '../src/vault/pdf.js';
import { extractBiomarkers, extractRecord } from '../src/vault/pdf-extractor.js';
import { uploadRecord, syncRecords } from '../src/vault/records.js';
import { buildVisitBrief, generateVisitBrief } from '../src/vault/visit-brief.js';
import { liveSettings, now, log, profile, period, session, conversation } from './fixtures.js';

it('extracts exact measurements from searchable lab and prenatal PDFs locally', async () => {
  const sample = await sampleRecordPdf('lab');
  expect(sample.subarray(0, 5).toString()).toBe('%PDF-');
  const lab = await extractRecord('Lab.pdf', sample);
  expect(lab.record_kind).toBe('lab_panel');
  expect(lab.biomarkers_json).toEqual([
    { name: 'Hemoglobin', value: 11.4, unit: 'g/dL', flag: 'low' },
    { name: 'Ferritin', value: 11, unit: 'ng/mL', flag: 'low' },
    { name: 'TSH', value: 2.1, unit: 'mIU/L', flag: 'normal' },
    { name: 'Vitamin D', value: 32, unit: 'ng/mL', flag: 'normal' },
    { name: 'Vitamin B12', value: 440, unit: 'pg/mL', flag: 'normal' },
    { name: 'Fasting glucose', value: 89, unit: 'mg/dL', flag: 'normal' },
  ]);
  const scan = await extractRecord('Scan.pdf', await sampleRecordPdf('ultrasound'));
  expect(scan.record_kind).toBe('ultrasound');
  expect(scan.biomarkers_json).toEqual([
    { name: 'Gestational age', value: '16w 2d', unit: '', flag: 'info' },
    { name: 'Blood pressure', value: '112/72', unit: 'mmHg', flag: 'info' },
  ]);
  await expect(extractRecord('not.pdf', Buffer.from('not a PDF'))).rejects.toThrow('valid PDF');
});
it('applies only printed flags and reference ranges and does not silently change units', () => {
  expect(
    extractBiomarkers(
      'Ferritin (ng/mL): 12 15-100\nTSH 6.5 mIU/L 0.4–4.0\nHemoglobin 10 g/dL\nFerritin 3 mg/L',
    ),
  ).toEqual([
    { name: 'Ferritin', value: 12, unit: 'ng/mL', flag: 'low' },
    { name: 'TSH', value: 6.5, unit: 'mIU/L', flag: 'high' },
    { name: 'Hemoglobin', value: 10, unit: 'g/dL', flag: 'info' },
  ]);
});

describe('Box vault', () => {
  let db: ReturnType<typeof openDatabase>;
  let store: Store;
  let box: BoxVaultClient;
  const at = new Date(now);
  beforeEach(() => {
    db = openDatabase(':memory:');
    store = repositories(db);
    store.profiles.create(profile);
    box = new BoxVaultClient(new SpritesConnectorClient(loadConfig({}), db));
  });
  afterEach(() => db.close());

  it('creates missing folders through the gateway and reads paged file listings', async () => {
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === 'POST') {
        const { name } = JSON.parse(String(init.body));
        return Response.json({
          id: name === 'HerSpace' ? '1' : name === 'Records' ? '2' : '3',
          name,
          type: 'folder',
        });
      }
      if (String(url).includes('folders/2/items'))
        return Response.json({
          entries: [
            { name: 'file.pdf', id: String(url).includes('offset=1') ? '4' : '5', type: 'file' },
          ],
          total_count: 2,
        });
      return Response.json({ entries: [] });
    });
    box = new BoxVaultClient(new SpritesConnectorClient(loadConfig(liveSettings), db, transport));
    expect(await box.ensureFolderStructure()).toEqual({ records: '2', briefs: '3' });
    expect((await box.listRecords('2')).map((f) => f.id)).toEqual(['5', '4']);
    expect(transport).toHaveBeenCalledTimes(8);
  });
  it('rejects oversize documents and multipart overhead before sending, and bounds downloads', async () => {
    const transport = vi.fn<typeof fetch>(
      async () =>
        new Response('file', { headers: { 'content-length': String(64 * 1024 ** 2 + 1) } }),
    );
    box = new BoxVaultClient(new SpritesConnectorClient(loadConfig(liveSettings), db, transport));
    for (const size of [maxBoxUpload + 1, maxBoxUpload, maxBoxUpload - 1]) {
      await expect(
        box.uploadFile({
          folderId: '2',
          filename: 'test.pdf',
          bytes: new Uint8Array(size),
          contentType: 'application/pdf',
        }),
      ).rejects.toThrow('50 MiB');
    }
    expect(transport).not.toHaveBeenCalled();
    await expect(box.downloadFile('8')).rejects.toThrow('64 MiB');
  });
  it('orders multipart attributes before the document and uses the upload route', async () => {
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        'http://sprite.internal/v1/gateway/box/box-example/api/2.0/files/content',
      );
      const form = await new Request(url, init).formData();
      expect([...form.keys()]).toEqual(['attributes', 'file']);
      expect(JSON.parse(String(form.get('attributes')))).toEqual({
        parent: { id: '2' },
        name: 'report.md',
      });
      expect(await (form.get('file') as File).text()).toBe('hello');
      return Response.json({ entries: [{ id: '37', type: 'file', name: 'report.md' }] });
    });
    box = new BoxVaultClient(new SpritesConnectorClient(loadConfig(liveSettings), db, transport));
    expect(
      (
        await box.uploadFile({
          folderId: '2',
          filename: 'report.md',
          bytes: Buffer.from('hello'),
          contentType: 'text/markdown',
        })
      ).id,
    ).toBe('37');
    expect(transport).toHaveBeenCalledOnce();
  });
  it('imports a Box brief as one readable document without mining its contents as a lab', async () => {
    const { briefs } = await box.ensureFolderStructure();
    const pdf = await box.uploadFile({
      folderId: briefs,
      filename: 'Past brief.pdf',
      bytes: await sampleRecordPdf('lab'),
      contentType: 'application/pdf',
    });
    await box.uploadFile({
      folderId: briefs,
      filename: 'Past brief.md',
      bytes: Buffer.from('# Past brief\nFerritin 11 ng/mL Low'),
      contentType: 'text/markdown',
    });
    const synced = await syncRecords(store, box, profile.id, at);
    expect(synced).toHaveLength(2);
    expect(synced[1]).toMatchObject({
      record_kind: 'visit_brief',
      extracted_text: '# Past brief\nFerritin 11 ng/mL Low',
      box_file_id: pdf.id,
      biomarkers_json: [],
    });
  });
  it('upserts synced records idempotently and supports direct text uploads', async () => {
    await syncRecords(store, box, profile.id, at);
    await uploadRecord(
      store,
      box,
      profile.id,
      at,
      'my notes.md',
      Buffer.from('**TSH** 6 mIU/L HIGH'),
    );
    await syncRecords(store, box, profile.id, at);
    expect(store.records.list()).toHaveLength(2);
    expect(store.records.list()[0]?.biomarkers_json[0]).toMatchObject({ value: 6, flag: 'high' });
    expect(store.traces.list().every((t) => t.outcome === 'preview_mock')).toBe(true);
  });
  it('keeps prior uploads distinct when a preview connector restarts', async () => {
    const first = await uploadRecord(
      store,
      box,
      profile.id,
      at,
      'report.md',
      Buffer.from('First test'),
    );
    const restarted = new BoxVaultClient(new SpritesConnectorClient(loadConfig({}), db));
    const second = await uploadRecord(
      store,
      restarted,
      profile.id,
      at,
      'report.md',
      Buffer.from('Second test'),
    );
    expect(first.box_file_id).not.toBe(second.box_file_id);
    expect(store.records.get(first.id)?.extracted_text).toBe('First test');
    expect(store.records.get(second.id)?.extracted_text).toBe('Second test');
  });
  it('makes a real single page PDF and Markdown pair with recent history and persists its Box identity', async () => {
    store.logs.create(log);
    store.logs.create({ ...log, id: 'old', log_date: '2026-10-29', symptoms_json: ['insomnia'] });
    store.sessions.create(session);
    store.periods.create(period);
    store.conversations.create({
      ...conversation,
      safety_level: 'caution',
      transcript: 'Recurring dizziness',
    });
    const [report] = await syncRecords(store, box, profile.id, at);
    expect((await buildVisitBrief(store, profile, at)).markdown).not.toContain('Ferritin');
    reviewEvidence(
      store,
      report!,
      at,
      {
        sourceVersion: 1,
        decisions: report!.biomarkers_json.map((_, index) => ({ action: 'confirm', index })),
      },
      '1',
    );
    const result = await generateVisitBrief(store, box, profile, at);
    expect(result.pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const pages = await extractText(new Uint8Array(result.pdf), { mergePages: true });
    expect(pages.totalPages).toBe(1);
    for (const s of [
      'Cycle overview',
      'Average cycle 28 days',
      'cramps',
      'Warm wrap',
      'Ferritin 11 ng/mL (low)',
      'Recurring dizziness',
    ]) {
      expect(pages.text).toContain(s);
      expect(result.markdown).toContain(s);
    }
    expect(pages.text).not.toContain('insomnia');
    const files = await box.listRecords('3');
    expect(files.map((f) => f.name.split('.').pop())).toEqual(['pdf', 'md']);
    expect(await box.downloadFile(files[0]!.id)).toEqual(result.pdf);
    expect((await box.downloadFile(files[1]!.id)).toString()).toBe(result.markdown);
    expect(store.records.get(result.record.id)).toMatchObject({
      record_kind: 'visit_brief',
      box_file_id: files[0]!.id,
    });
  });
  it('reports pregnancy dates and movement counts in the pregnancy brief', async () => {
    store.logs.create({ ...log, fetal_kicks: 7 });
    const brief = await buildVisitBrief(
      store,
      { ...profile, mode: 'pregnancy', lmp_date: '2026-08-21' },
      at,
    );
    const pdf = await extractText(new Uint8Array(brief.pdf), { mergePages: true });
    expect(pdf.totalPages).toBe(1);
    expect(pdf.text).toContain('Week 18, day 3');
    expect(pdf.text).toContain('2027-05-28');
    expect(pdf.text).toContain('Recorded movements: 7');
    expect(pdf.text).toContain('anatomy scan');
  });
  it.each([403, 405])('confirms only a blocked sentinel request for gateway %s', async (status) => {
    const transport = vi.fn<typeof fetch>(async () => new Response(null, { status }));
    expect(await box.verifyDeleteProtection()).toMatchObject({
      verified: false,
      outcome: 'preview_mock',
    });
    box = new BoxVaultClient(new SpritesConnectorClient(loadConfig(liveSettings), db, transport));
    await expect(box.verifyDeleteProtection('12')).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    expect(await box.verifyDeleteProtection()).toEqual({
      status,
      blocked: true,
      verified: true,
      outcome: 'blocked_by_gateway',
    });
    expect(transport.mock.calls[0]![0]).toMatch(/\/files\/0$/);
    expect(store.traces.list()[0]).toMatchObject({
      method: 'DELETE',
      status_code: status,
      outcome: 'blocked_by_gateway',
    });
  });
});

it('keeps undated, ambiguous and non-fasting records literal, without guessing missing or negative lab results', async () => {
  const data = await extractRecord(
    'notes.txt',
    Buffer.from(
      'Birth date: 1990-01-01\nDate: 2026-02-30\nGlucose 93 mg/dL\nTSH -4 mIU/L\nFerritin missing ng/mL\nFerritin 1,200 ng/mL',
    ),
  );
  expect(data.origin.reportedDate).toBeNull();
  expect(data.biomarkers_json).toEqual([
    { name: 'Glucose', value: 93, unit: 'mg/dL', flag: 'info' },
  ]);
  const mixed = await extractRecord(
    'dates.md',
    Buffer.from('Collected:2026-12-01\nReport date: 2026-12-02\n'),
  );
  expect(mixed.origin.reportedDate).toBeNull();
  expect(
    (await extractRecord('date.md', Buffer.from('Collected:2026-12-01'))).origin.reportedDate,
  ).toBe('2026-12-01');
  await expect(extractRecord('../source.md', Buffer.from('notes'))).rejects.toThrow(
    'plain filename',
  );
  await expect(extractRecord('notes.md', Buffer.from('notes\u202e disguise'))).rejects.toThrow(
    'readable text',
  );
});
