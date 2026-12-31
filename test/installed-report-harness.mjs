import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { renderPdf } from '../src/vault/pdf.ts';
import { withJournal } from './installed-brief-harness.mjs';

export async function privateReport(directory, report) {
  const original = await renderPdf('Visit preparation', (doc) => {
    doc.text('Report date: 2026-03-12');
    doc.text('Visit preparation');
    doc.text('Ferritin 19.20 ng/mL');
    doc.text('Hemoglobin 12.8 g/dL');
    doc.addPage().text('TSH 1.29 mIU/L 0.4 - 4.0');
  });
  const expected = createHash('sha256').update(original).digest('hex');
  const transfers = [];
  function observe(method, path) {
    if (method === 'POST' && path.startsWith('/api/vault/')) transfers.push(path);
  }
  function verify({ importOnly = false } = {}) {
    withJournal(directory, (db) => {
      const records = db
        .prepare(
          'SELECT source_id,filename,sha256,mime,original,reported_date,parser FROM report_documents',
        )
        .all();
      assert.equal(records.length, 1);
      const [stored] = records;
      assert.equal(stored.filename, report);
      assert.equal(stored.mime, 'application/pdf');
      assert.equal(stored.reported_date, '2026-03-12');
      assert.equal(stored.sha256, expected);
      assert.ok(Buffer.from(stored.original).equals(original));
      assert.match(stored.parser, /unpdf .*PDF\.js [\d.]+/);
      assert.equal(db.prepare('SELECT count(*) n FROM provider_jobs').get().n, 0);
      if (importOnly) {
        assert.deepEqual(transfers, ['/api/vault/local']);
        assert.equal(db.prepare('SELECT count(*) n FROM report_reviews').get().n, 0);
        return;
      }
      const id = stored.source_id;
      assert.deepEqual(transfers, [
        '/api/vault/local',
        '/api/vault/records/' + id + '/review',
        '/api/vault/visit-brief',
        '/api/vault/visit-brief',
      ]);
      const rows = db
        .prepare(
          'SELECT revision,version,provenance,decisions_json,model_grant,document_grant FROM report_reviews WHERE source_id=?',
        )
        .all(id);
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.equal(row.version, 1);
      assert.equal(row.revision, 2);
      assert.equal(row.provenance, 'owner');
      assert.equal(row.model_grant, null);
      assert.equal(row.document_grant, null);
      assert.deepEqual(JSON.parse(row.decisions_json), [
        {
          index: 0,
          action: 'amend',
          result: { name: 'Ferritin', value: 21.6, unit: 'ng/mL', flag: 'info' },
        },
        { index: 1, action: 'exclude' },
        { index: 2, action: 'confirm' },
      ]);
      const briefs = db
        .prepare(
          `
        SELECT s.selection_json,b.pdf,b.destination,r.extracted_text
        FROM brief_files b JOIN brief_selections s USING(profile_id,source_id)
        JOIN medical_records r ON r.profile_id=b.profile_id AND r.id=b.source_id
      `,
        )
        .all();
      assert.equal(briefs.length, 1);
      const [brief] = briefs;
      assert.equal(brief.destination, 'local');
      assert.deepEqual(JSON.parse(brief.selection_json).selected, [
        { id, kind: 'report', version: 1, revision: 2, field: 0 },
      ]);
      const options = { input: Buffer.from(brief.pdf), encoding: 'utf8' };
      assert.match(execFileSync('pdfinfo', ['-'], options), /^Pages:\s+1$/m);
      for (const text of [brief.extracted_text, execFileSync('pdftotext', ['-', '-'], options)]) {
        assert.match(text, /Ferritin 21\.6 ng\/mL/);
        assert.doesNotMatch(text, /19\.2|Hemoglobin|12\.8|TSH|1\.29|Visit preparation/);
      }
    });
  }
  return { original, expected, observe, verify };
}
