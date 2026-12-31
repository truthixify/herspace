import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function withJournal(directory, inspect) {
  const spaces = join(directory, 'spaces');
  const files = readdirSync(spaces).filter((name) => name.endsWith('.db'));
  assert.equal(files.length, 1);
  const db = new DatabaseSync(join(spaces, files[0]), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    return inspect(db);
  } finally {
    db.close();
  }
}

export function appleBriefSimulator() {
  const id = process.env.IOS_SIMULATOR_ID;
  assert.match(
    id ?? '',
    /^[A-F0-9-]{36}$/i,
    'Select a dedicated, booted iPhone or iPad simulator.',
  );
  const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });
  const devices = JSON.parse(simctl('list', 'devices', 'booted', '--json')).devices;
  assert.ok(
    Object.values(devices)
      .flat()
      .some((device) => device.udid === id),
  );
  async function exercise(method) {
    const run = spawn(
      'make',
      [
        'ios-simulator-test',
        'IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/CompanionTests/' + method,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );
    const [code] = await once(run, 'exit');
    assert.equal(code, 0);
  }
  return { id, simctl, exercise };
}

export function readApprovedCopy(directory, origin, options) {
  return withJournal(directory, (db) => inspectApprovedCopy(db, origin, options));
}

export function inspectApprovedCopy(db, origin, { corrected = false } = {}) {
  for (const table of ['daily_logs', 'brief_sources', 'brief_selections', 'brief_files']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 1, table);
  }
  for (const table of ['brief_previews', 'box_brief_parts']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0, table);
  }
  const row = db
    .prepare(
      `
      SELECT r.profile_id, r.id, r.extracted_text, b.pdf, b.destination, b.outdated,
        s.selection_json, s.previewed_at, s.digest, l.id AS log_id, l.pain_level, l.energy_level, e.origin, e.revision
      FROM brief_files b JOIN brief_selections s USING(profile_id,source_id)
      JOIN medical_records r ON r.profile_id=b.profile_id AND r.id=b.source_id
      JOIN brief_sources c ON c.profile_id=b.profile_id AND c.brief_id=b.source_id
      JOIN daily_logs l ON l.profile_id=c.profile_id AND l.id=c.source_id
      JOIN entry_sources e ON e.profile_id=c.profile_id AND e.source_id=c.source_id
      WHERE r.record_kind='visit_brief' AND e.kind='log' AND e.removed_at IS NULL
    `,
    )
    .get();
  assert.ok(row, 'The kept brief must link to the originating check-in.');
  assert.equal(row.origin, origin);
  assert.equal(row.revision, corrected ? 2 : 1);
  assert.equal(row.energy_level, corrected ? 3 : null);
  assert.equal(row.pain_level, 0);
  assert.equal(row.destination, 'local');
  assert.equal(row.outdated, corrected ? 1 : 0);
  const selection = JSON.parse(row.selection_json);
  assert.deepEqual(selection.selected, [{ id: row.log_id, revision: 1, kind: 'log' }]);
  assert.equal(selection.questions.length, 0);
  const pdf = Buffer.from(row.pdf);
  const digest = createHash('sha256')
    .update(
      JSON.stringify([row.profile_id, row.id, row.previewed_at, selection, row.extracted_text]),
    )
    .update(pdf)
    .digest('hex');
  assert.ok(digest === row.digest, 'Saved output diverged from the reviewed preview.');
  const read = (program, args) => execFileSync(program, args, { input: pdf, encoding: 'utf8' });
  assert.match(read('pdfinfo', ['-']), /^Pages:\s+1$/m);
  assert.ok(row.extracted_text.includes('Pain 0/10'));
  assert.ok(read('pdftotext', ['-', '-']).includes('Pain 0/10'));
  return { digest, fileDigest: createHash('sha256').update(pdf).digest('hex') };
}
