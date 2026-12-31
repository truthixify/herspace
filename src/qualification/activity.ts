import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { stamp } from '../connectors/assignment.js';

export const observationLife = 24 * 60 * 60 * 1000;

type Request = {
  db: DatabaseSync;
  run: string;
  device: string;
  calls: { id: string; role: string; versionedFile?: string }[];
  changed?: boolean;
};
const request = new AsyncLocalStorage<Request>();
const hasWindow = (db: DatabaseSync) =>
  !!db
    .prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='qualification_window'")
    .get();

// A window opened by an older build has no record of approved copies. Only a new run can start collecting them.
export function hasBriefObservations(db: DatabaseSync) {
  return (
    db
      .prepare(
        `SELECT count(*) n FROM main.sqlite_schema
      WHERE type='table' AND name IN ('qualification_kept','qualification_reads')`,
      )
      .get()?.n === 2
  );
}

// Child records can exist only under an approved marker. Removing an entry or exchange also removes its link.
export function startObservations(db: DatabaseSync, key: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS qualification_start(
    run TEXT PRIMARY KEY REFERENCES qualification_window(receipt) ON DELETE CASCADE,
    empty INTEGER NOT NULL CHECK(empty IN (0,1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS qualification_entries(
    run TEXT NOT NULL REFERENCES qualification_start(run) ON DELETE CASCADE,
    entry TEXT NOT NULL REFERENCES daily_logs(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
    writer TEXT NOT NULL,reader TEXT,declined INTEGER NOT NULL CHECK(declined IN (0,1)),
    PRIMARY KEY(run,entry)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS qualification_kept(
    run TEXT NOT NULL REFERENCES qualification_start(run) ON DELETE CASCADE,
    profile_id TEXT NOT NULL CHECK(profile_id='owner'), brief TEXT NOT NULL,device TEXT NOT NULL, kept TEXT NOT NULL,
    PRIMARY KEY(run,brief),
    FOREIGN KEY(profile_id,brief) REFERENCES brief_selections(profile_id,source_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS qualification_reads(
    run TEXT NOT NULL, brief TEXT NOT NULL, part TEXT NOT NULL CHECK(part IN ('pdf','markdown')),
    exchange TEXT NOT NULL UNIQUE REFERENCES provider_requests(id) ON DELETE CASCADE,
    versioned_file TEXT NOT NULL,device TEXT NOT NULL, PRIMARY KEY(run,brief,part),
    FOREIGN KEY(run,brief) REFERENCES qualification_kept(run,brief) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS qualification_turns(
    run TEXT NOT NULL REFERENCES qualification_start(run) ON DELETE CASCADE,
    turn TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
    device TEXT NOT NULL,expected INTEGER NOT NULL,changed INTEGER CHECK(changed IN(0,1)),PRIMARY KEY(run,turn,revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS qualification_calls(
    run TEXT NOT NULL,turn TEXT NOT NULL,revision INTEGER NOT NULL,
    exchange TEXT PRIMARY KEY REFERENCES provider_requests(id) ON DELETE CASCADE,role TEXT NOT NULL,
    FOREIGN KEY(run,turn,revision) REFERENCES qualification_turns(run,turn,revision) ON DELETE CASCADE
  ) STRICT;`);
  db.prepare(
    `INSERT INTO qualification_start(run,empty)
    SELECT ?,NOT EXISTS(SELECT 1 FROM entry_sources)
    AND NOT EXISTS(SELECT 1 FROM write_receipts WHERE operation='log')
    AND NOT EXISTS(SELECT 1 FROM consent_events WHERE granted=1)
    AND NOT EXISTS(SELECT 1 FROM provider_requests)
    AND NOT EXISTS(SELECT 1 FROM memory_copies)
    AND NOT EXISTS(SELECT 1 FROM connector_traces)`,
  ).run(key);
}

export function forgetObservations(db: DatabaseSync, expiredOnly = false) {
  if (!hasWindow(db)) return;
  if (expiredOnly)
    db.prepare('DELETE FROM qualification_window WHERE started<?').run(
      new Date(Date.now() - observationLife).toISOString(),
    );
  else db.exec('DELETE FROM qualification_window');
}

function active(db: DatabaseSync) {
  if (!hasWindow(db)) return;
  const now = Date.now();
  const row = db.prepare('SELECT receipt,started FROM qualification_window WHERE id=1').get();
  if (!row || typeof row.receipt !== 'string') return;
  const at = Date.parse(String(row.started));
  if (at <= now && at + observationLife >= now) return row.receipt;
}
export function observeClient<T>(db: DatabaseSync, device: string, work: () => T): T {
  const run = active(db);
  if (!run) return work();
  return request.run({ db, run, device: stamp([run, 'client', device]), calls: [] }, work);
}
function current(db: DatabaseSync) {
  const trace = request.getStore();
  return trace?.db === db && trace.run === active(db) ? trace : undefined;
}

export function noteExchange(
  db: DatabaseSync,
  id: string,
  provider: string,
  path: string,
  query?: string,
  indexVerification = false,
) {
  const trace = request.getStore();
  if (trace?.db !== db) return;
  const role =
    provider === 'deepgram'
      ? path === 'v1/listen'
        ? 'listen'
        : path === 'v1/speak'
          ? 'speak'
          : 'other'
      : provider === 'pinecone'
        ? !indexVerification && /\/(?:query|search)$/.test(path)
          ? 'recall'
          : 'index'
        : provider;
  const file = provider === 'box' && /^2\.0\/files\/(\d+)\/content$/.exec(path)?.[1];
  const version = file && /^version=(\d+)$/.exec(query ?? '')?.[1];
  const versionedFile = version ? stamp([trace.run, 'box-read', file, version]) : undefined;
  trace.calls.push({ id, role, versionedFile });
}
export function compareReply(db: DatabaseSync, differs: () => boolean) {
  const trace = current(db);
  if (trace) trace.changed = differs();
}

export function noteTurn(db: DatabaseSync, id: string, revision: number) {
  const trace = current(db);
  if (!trace) return;
  db.prepare('INSERT INTO qualification_turns VALUES(?,?,?,?,?,?)').run(
    trace.run,
    id,
    revision,
    trace.device,
    trace.calls.length,
    trace.changed === undefined ? null : Number(trace.changed),
  );
  // A long-running request can outlive the bounded provider journal. Preserve the reply and withhold incomplete proof.
  const link = db.prepare(
    'INSERT INTO qualification_calls SELECT ?,?,?,id,? FROM provider_requests WHERE id=?',
  );
  for (const call of trace.calls) link.run(trace.run, id, revision, call.role, call.id);
}

export function noteEntry(db: DatabaseSync, id: string, declined: () => boolean) {
  const trace = current(db);
  if (!trace) return;
  db.prepare(
    `INSERT INTO qualification_entries(run,entry,revision,writer,declined)
  SELECT ?,source_id,revision,?,? FROM entry_sources
  WHERE profile_id='owner' AND source_id=? AND kind='log' AND removed_at IS NULL`,
  ).run(trace.run, trace.device, Number(declined()), id);
}

export function noteRead(db: DatabaseSync, id: string) {
  const trace = current(db);
  if (!trace) return;
  db.prepare(
    `UPDATE qualification_entries SET reader=? WHERE run=? AND entry=? AND writer<>? AND reader IS NULL
 AND EXISTS(SELECT 1 FROM entry_sources s WHERE s.profile_id='owner' AND s.source_id=? AND s.revision=qualification_entries.revision AND s.removed_at IS NULL)`,
  ).run(trace.device, trace.run, id, trace.device, id);
}

export function noteKeptBrief(db: DatabaseSync, brief: string) {
  const trace = current(db);
  if (!trace || !hasBriefObservations(db)) return;
  db.prepare("INSERT INTO qualification_kept VALUES(?,'owner',?,?,?)").run(
    trace.run,
    brief,
    trace.device,
    new Date().toISOString(),
  );
}

export function noteVerifiedCopy(
  db: DatabaseSync,
  brief: string,
  part: 'pdf' | 'markdown',
  file: string,
  version: string,
) {
  const trace = current(db);
  if (!trace || !hasBriefObservations(db)) return;
  const key = stamp([trace.run, 'box-read', file, version]);
  const call = trace.calls.findLast((c) => c.versionedFile === key);
  if (!call) return;
  db.prepare(
    `INSERT INTO qualification_reads
    SELECT k.run,k.brief,?,p.id,?,? FROM qualification_kept k
    JOIN provider_requests p ON p.profile_id=k.profile_id AND p.id=? AND p.purpose='box'
    WHERE k.run=? AND k.brief=? AND p.outcome='response'
    ON CONFLICT(run,brief,part) DO UPDATE SET exchange=excluded.exchange,
      versioned_file=excluded.versioned_file,device=excluded.device`,
  ).run(part, key, trace.device, call.id, trace.run, brief);
}
