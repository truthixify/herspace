import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hasBriefObservations } from './activity.js';
import { stamp } from '../connectors/assignment.js';
import { repositories } from '../storage/repositories.js';
import { frozen } from '../vault/brief-delivery.js';
import { checksum } from '../vault/original.js';
import { safetyVersion } from '../domain/safety-rules.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const proof = hash.nullable();
export const modelName = z.enum(['openai', 'anthropic', 'google-gemini', 'openrouter']);
const turn = z.strictObject({
  receipt: hash,
  device: hash,
  revision: z.int().positive(),
  intact: z.boolean(),
  input: proof,
  output: proof,
  index: proof,
  recall: proof,
  timedSource: z.boolean(),
  screened: z.boolean(),
  model: modelName.nullable(),
  requests: z.int().nonnegative(),
  exchange: proof,
  destination: proof,
  decision: proof,
  changed: z.boolean(),
  result: z.enum(['absent', 'response', 'refused', 'failed', 'unknown', 'sending', 'multiple']),
});
export const journey = z.strictObject({
  initiallyEmpty: z.boolean(),
  noOptionalExchanges: z.boolean(),
  invalidations: z.array(hash).max(12),
  entry: z.strictObject({ receipt: hash, writer: hash, reader: proof }).nullable(),
  turns: z.array(turn).max(8),
  earlierTurns: z.boolean(),
  entryBriefs: z
    .array(
      z.strictObject({
        entry: hash,
        revision: z.int().positive(),
        writer: hash,
        keeper: hash,
        receipt: hash,
        files: hash,
        delivery: z.strictObject({ device: hash, pdf: hash, markdown: hash }).nullable(),
      }),
    )
    .max(4),
  documents: z
    .array(
      z.strictObject({
        receipt: hash,
        imported: hash,
        reviewed: z.boolean(),
        pdf: hash,
        markdown: hash,
        audit: proof,
        current: z.boolean(),
      }),
    )
    .max(4),
});
export type Journey = z.infer<typeof journey>;

function turns(db: DatabaseSync, run: string, started: string) {
  const rows = db
    .prepare(
      `SELECT q.*, c.input_mode,c.audio_available,r.rules_version,r.stage,
   r.listen_digest,r.speech_digest, a.response_digest,
   json_extract(a.outcome,'$.kind') AS kind,json_extract(a.outcome,'$.provider') AS provider,
   json_extract(a.outcome,'$.model') AS model,json_extract(a.outcome,'$.downstream') AS downstream
 FROM qualification_turns q JOIN conversations c ON c.id=q.turn AND c.profile_id='owner'
 JOIN turn_reviews r ON r.conversation_id=q.turn AND r.profile_id=c.profile_id AND r.revision=q.revision
 JOIN entry_sources s ON s.profile_id=c.profile_id AND s.source_id=c.id AND s.revision=q.revision AND s.removed_at IS NULL
 LEFT JOIN conversation_choices a ON a.conversation_id=c.id AND a.profile_id=c.profile_id
 WHERE q.run=? AND r.assessed_at>=? ORDER BY q.rowid DESC LIMIT 9`,
    )
    .all(run, started);
  const exchanges =
    db.prepare(`SELECT l.role,p.id,p.grant_id,p.destination,p.purpose,p.outcome,p.started,p.finished
 FROM qualification_calls l JOIN provider_requests p ON p.id=l.exchange AND p.profile_id='owner'
 JOIN consent_events g ON g.profile_id=p.profile_id AND g.id=p.grant_id AND g.purpose=p.purpose
 AND g.granted=1 AND g.version=p.version AND g.destination=p.destination AND g.effective_at<=p.started
 AND json_extract(g.terms_json,'$.recipient')=p.recipient
 WHERE l.run=? AND l.turn=? AND l.revision=? AND p.started>=?
 AND NOT EXISTS(SELECT 1 FROM consent_events newer WHERE newer.profile_id=g.profile_id AND newer.purpose=g.purpose
   AND newer.id>g.id AND newer.effective_at<p.started) ORDER BY l.rowid`);
  const memory = db.prepare(`SELECT m.operation_id,m.remote_id,m.revision, m.proof,
   EXISTS(SELECT 1 FROM care_timers t JOIN relief_sessions h ON h.id=t.session_id AND h.profile_id=t.profile_id
   WHERE t.profile_id=m.profile_id AND t.session_id=m.source_id AND t.state='completed' AND t.elapsed_ms>0
   AND h.started_at>=? AND h.completed_at IS NOT NULL) timed
 FROM conversation_evidence e
 JOIN memory_copies m USING(profile_id,source_id,revision)
 JOIN entry_sources s USING(profile_id,source_id,revision)
 JOIN provider_jobs j ON j.profile_id=m.profile_id AND j.source_id=m.source_id AND j.revision=m.revision
   AND j.operation_id=m.operation_id AND j.destination='memory'
 JOIN memory_sources u ON u.profile_id=m.profile_id AND u.source_id=m.source_id AND u.revision=m.revision AND u.grant_id=j.grant_id
 WHERE e.profile_id='owner' AND e.conversation_id=? AND e.route='memory'
 AND m.removed_at IS NULL AND s.removed_at IS NULL AND m.sent_at>=? AND m.confirmed_at>=m.sent_at
 AND m.retrieved_at>=m.confirmed_at AND j.evidence='confirmed' AND j.status='complete'
 AND j.grant_id=? AND m.recipient=? AND m.purpose='memory'`);
  const turns = rows.slice(0, 8).map((row) => {
    const calls = exchanges.all(run, row.turn!, row.revision!, started);
    const intact =
      calls.length === row.expected &&
      calls.every((c) => !!c.finished && String(c.finished) >= String(c.started));
    const token = stamp([run, 'turn', row.turn, row.revision]);
    const approved = (role: string, purpose: string) =>
      calls.filter((c) => c.role === role && c.purpose === purpose && c.outcome === 'response');
    const listen = approved('listen', 'voice'),
      speak = approved('speak', 'voice');
    const recall = approved('recall', 'memory').at(0);
    const copy =
      recall && intact
        ? memory.get(started, row.turn!, started, recall.grant_id!, recall.destination!)
        : undefined;
    const models = calls.filter((c) => c.purpose === 'model' || c.purpose === 'document-model');
    const one = models.length === 1 ? models[0] : undefined;
    const selected = modelName.safeParse(one?.role).data ?? null;
    const screened =
      row.rules_version === safetyVersion &&
      ['original', 'answered', 'warning'].includes(String(row.stage));
    const decision =
      intact &&
      screened &&
      selected &&
      one?.outcome === 'response' &&
      row.provider === selected &&
      row.kind === 'assisted' &&
      row.response_digest &&
      row.model &&
      (selected !== 'openrouter' || row.downstream) &&
      (row.stage === 'original' || row.stage === 'answered')
        ? stamp([token, 'choice', one.id, row.response_digest, row.model, row.downstream])
        : null;
    return {
      receipt: token,
      device: row.device,
      revision: row.revision,
      intact,
      screened,
      input:
        intact && row.input_mode === 'voice' && row.listen_digest && listen.length === 1
          ? stamp([run, 'recognition', row.listen_digest])
          : null,
      output:
        intact && row.audio_available === 1 && row.speech_digest && speak.length === 1
          ? stamp([run, 'synthesis', row.speech_digest])
          : null,
      index: copy
        ? stamp([run, 'write', copy.operation_id, copy.remote_id, copy.revision, copy.proof])
        : null,
      recall: copy ? stamp([token, 'read', recall?.id, copy.operation_id, copy.revision]) : null,
      timedSource: copy?.timed === 1,
      requests: models.length,
      model: selected,
      result: one?.outcome ?? (models.length ? 'multiple' : 'absent'),
      exchange: one ? stamp([token, 'request', one.id]) : null,
      destination: one ? stamp([run, 'recipient', one.destination, one.grant_id]) : null,
      decision,
      changed: !!decision && row.changed === 1,
    };
  });
  return { turns, earlierTurns: rows.length > 8 };
}

function documents(db: DatabaseSync, run: string, started: string) {
  const pairs = db
    .prepare(
      `SELECT b.source_id,b.outdated, i.file_id original,i.file_version imported,i.sha256 original_digest,
 p.file_id pdf,p.version pdf_version,p.sha256 pdf_digest,m.file_id markdown,m.version md_version,m.sha256 md_digest,
 (EXISTS(SELECT 1 FROM json_each(r.decisions_json) j WHERE json_extract(j.value,'$.action')='amend') AND
  EXISTS(SELECT 1 FROM json_each(r.decisions_json) j WHERE json_extract(j.value,'$.action')='exclude')) reviewed
 FROM brief_files b JOIN brief_selections x USING(profile_id,source_id)
 JOIN brief_sources s ON s.profile_id=b.profile_id AND s.brief_id=b.source_id
 JOIN box_sources i ON i.profile_id=s.profile_id AND i.source_id=s.source_id
 JOIN report_reviews r ON r.profile_id=i.profile_id AND r.source_id=i.source_id AND r.version=i.version
 JOIN report_documents d ON d.profile_id=i.profile_id AND d.source_id=i.source_id AND d.version=i.version AND d.sha256=i.sha256
 JOIN box_brief_parts p ON p.profile_id=b.profile_id AND p.source_id=b.source_id AND p.account=i.account AND p.part='pdf'
 JOIN box_brief_parts m ON m.profile_id=p.profile_id AND m.source_id=b.source_id AND m.account=p.account AND m.part='markdown' AND m.folder=p.folder
 WHERE b.profile_id='owner' AND b.destination='box' AND i.captured_at>=?
 AND i.superseded_at IS NULL AND r.reviewed_at>=i.captured_at AND x.previewed_at>=r.reviewed_at
 AND m.file_id<>p.file_id AND p.sent_at>=x.previewed_at AND m.sent_at>=x.previewed_at
 AND p.verified_at>=p.sent_at AND m.verified_at>=m.sent_at
 ORDER BY p.verified_at DESC,r.revision DESC LIMIT 4`,
    )
    .all(started);
  const audit = db
    .prepare(
      `SELECT e.actor,e.resource,e.reference,e.provider_digest FROM audit_events e
 JOIN provider_requests p ON p.id=e.reference AND p.purpose='audit' AND p.grant_id=e.grant_id AND p.profile_id='owner'
 JOIN consent_events g ON p.grant_id=g.id AND g.purpose=p.purpose AND g.profile_id=p.profile_id
 AND g.granted=1 AND g.destination=p.destination
 WHERE e.action='resource.saved' AND e.status='confirmed' AND e.occurred_at>=? AND e.provider_digest IS NOT NULL
 AND e.confirmed_at>=e.occurred_at`,
    )
    .all(started);
  return pairs.map((row) => {
    const observed = audit.find(
      (event) => event.resource === stamp(['resource', event.actor, row.source_id]),
    );
    const receipt = stamp([run, 'brief', row.source_id]);
    return {
      receipt,
      current: row.outdated === 0,
      reviewed: row.reviewed === 1,
      imported: stamp([run, 'document', row.original, row.imported, row.original_digest]),
      pdf: stamp([receipt, 'pdf', row.pdf, row.pdf_version, row.pdf_digest]),
      markdown: stamp([receipt, 'markdown', row.markdown, row.md_version, row.md_digest]),
      audit: observed ? stamp([receipt, observed.reference, observed.provider_digest]) : null,
    };
  });
}
function entryBriefs(db: DatabaseSync, run: string, started: string) {
  if (!hasBriefObservations(db)) return [];
  const rows = db
    .prepare(
      `SELECT k.brief,k.device,k.kept,x.digest,q.entry,q.writer,s.revision
    FROM qualification_kept k JOIN brief_selections x ON x.profile_id=k.profile_id AND x.source_id=k.brief
    JOIN brief_files b USING(profile_id,source_id)
    JOIN brief_sources bs ON bs.profile_id=k.profile_id AND bs.brief_id=k.brief
    JOIN qualification_entries q ON q.run=k.run AND q.entry=bs.source_id
    JOIN entry_sources s ON s.profile_id=k.profile_id AND s.source_id=q.entry AND s.kind='log' AND s.revision=q.revision
    JOIN json_each(x.selection_json,'$.selected') pick
      ON json_extract(pick.value,'$.kind')='log' AND json_extract(pick.value,'$.id')=s.source_id
      AND json_extract(pick.value,'$.revision')=s.revision
    WHERE k.run=? AND k.profile_id='owner' AND b.outdated=0 AND s.removed_at IS NULL
      AND s.received_at>=? AND x.previewed_at>=s.received_at AND k.kept>=x.previewed_at
    ORDER BY k.rowid DESC,q.rowid LIMIT 4`,
    )
    .all(run, started);
  const reads = db.prepare(`SELECT r.device,r.exchange,r.versioned_file,b.*,p.grant_id,p.destination
    FROM qualification_reads r JOIN box_brief_parts b ON b.profile_id='owner'
      AND b.source_id=r.brief AND b.part=r.part
    JOIN provider_requests p ON p.id=r.exchange AND p.purpose='box' AND p.profile_id=b.profile_id
    JOIN consent_events g ON g.id=p.grant_id AND g.profile_id=p.profile_id AND g.purpose=p.purpose
      AND g.version=p.version AND g.destination=p.destination AND g.granted=1
      AND json_extract(g.terms_json,'$.recipient')=p.recipient AND g.effective_at<=p.started
    WHERE r.run=? AND r.brief=? AND b.sent_at>=? AND p.outcome='response'
      AND p.started>=b.sent_at AND p.finished>=p.started AND b.verified_at>=p.finished
      AND NOT EXISTS(SELECT 1 FROM consent_events later WHERE later.profile_id=g.profile_id
        AND later.purpose='box' AND later.id>g.id AND later.effective_at<p.started)`);
  const store = repositories(db);
  return rows.map((row) => {
    const record = store.records.get(String(row.brief));
    if (!record) throw new Error('The retained brief could not be checked.');
    const files = frozen(db, record);
    const receipt = stamp([run, 'brief', row.brief]);
    const copies = reads.all(run, row.brief!, row.kept!);
    const [pdf, markdown] = files.pair.map((item) =>
      copies.find(
        (p) =>
          p.part === item.part &&
          p.versioned_file === stamp([run, 'box-read', p.file_id, p.version]) &&
          p.bytes === item.bytes.length &&
          p.sha256 === checksum(item.bytes),
      ),
    );
    const both =
      files.prior === 'box' &&
      pdf &&
      markdown &&
      pdf.account === markdown.account &&
      pdf.folder === markdown.folder &&
      pdf.device === markdown.device &&
      pdf.grant_id === markdown.grant_id &&
      pdf.destination === markdown.destination &&
      pdf.file_id !== markdown.file_id &&
      pdf.file_id === record.box_file_id &&
      markdown.file_id === files.markdownId;
    return {
      entry: stamp([run, 'entry', row.entry, row.revision]),
      revision: row.revision,
      writer: row.writer,
      keeper: row.device,
      receipt,
      files: stamp([receipt, 'approved', row.digest]),
      delivery:
        both && pdf && markdown
          ? {
              device: pdf.device,
              pdf: stamp([receipt, 'pdf', pdf.exchange, pdf.versioned_file, pdf.sha256]),
              markdown: stamp([
                receipt,
                'markdown',
                markdown.exchange,
                markdown.versioned_file,
                markdown.sha256,
              ]),
            }
          : null,
    };
  });
}
export function journeyFor(db: DatabaseSync, run: string, started: string): Journey {
  const beginning = db.prepare('SELECT empty FROM qualification_start WHERE run=?').get(run);
  if (!beginning) throw new Error('Missing approved observation scope.');
  const entry = db
    .prepare(
      `SELECT q.entry,q.revision,q.writer,q.reader FROM qualification_entries q
 JOIN entry_sources s ON s.source_id=q.entry AND s.profile_id='owner' AND s.removed_at IS NULL
 AND s.revision=q.revision AND s.received_at>=?
 WHERE q.run=? AND q.declined=1 ORDER BY (q.reader IS NOT NULL) DESC,q.rowid LIMIT 1`,
    )
    .get(started, run);
  return journey.parse({
    initiallyEmpty: beginning.empty === 1,
    noOptionalExchanges: !db
      .prepare(
        `SELECT 1 FROM provider_requests WHERE started>=? UNION ALL
    SELECT 1 FROM consent_events WHERE granted=1 AND effective_at>=? UNION ALL
    SELECT 1 FROM connector_traces WHERE created_at>=? LIMIT 1`,
      )
      .get(started, started, started),
    invalidations: db
      .prepare('SELECT id FROM invalidated_sessions WHERE expires>? ORDER BY rowid DESC LIMIT 12')
      .all(Date.now())
      .map((r) => stamp([run, 'revocation', r.id])),
    entry: entry
      ? {
          receipt: stamp([run, 'entry', entry.entry, entry.revision]),
          writer: entry.writer,
          reader: entry.reader,
        }
      : null,
    ...turns(db, run, started),
    documents: documents(db, run, started),
    entryBriefs: entryBriefs(db, run, started),
  });
}
