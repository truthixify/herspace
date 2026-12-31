import { sourceSchema } from '../storage/history.js';
import { recordView } from '../vault/review.js';
import { readableHistory } from './export-text.js';
import { transaction } from '../storage/db.js';
import { careRecord } from '../storage/care.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { repositories } from '../storage/repositories.js';
import { HTTPError } from '../server/http.js';
import { digest, type AccessRegistry, type RequestAuthority } from './sessions.js';

export const operation = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
const format = z.enum(['json', 'text']);
export type ExportFormat = z.infer<typeof format>;
const exportRow = z.object({
  id: z.uuid(),
  environment: z.uuid(),
  device: z.uuid(),
  format,
  status: z.enum(['ready', 'transferring', 'retrieved', 'expired']),
  created: z.number(),
  expires: z.number(),
});
const day = 86400000;
const sections = {
  log: 'check_ins',
  movement: 'check_ins',
  period: 'periods',
  appointment: 'appointments',
  report: 'reports',
  care: 'care',
  conversation: 'conversations',
} as const;

function portableHistory(db: DatabaseSync, at: Date) {
  const store = repositories(db);
  const profile = store.profiles.get('owner');
  if (!profile) throw new HTTPError(404, 'Your space is unavailable.');
  const entries = db
    .prepare(
      "SELECT * FROM entry_sources WHERE profile_id='owner' AND removed_at IS NULL ORDER BY local_date,occurred_at,source_id",
    )
    .all()
    .map((raw) => {
      const row = sourceSchema.parse(raw);
      return { ...row, section: sections[row.kind] };
    });
  function rows(table: string): Record<string, unknown>[] {
    return db
      .prepare('SELECT * FROM ' + table + " WHERE profile_id='owner'")
      .all()
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) =>
            key.endsWith('_json') && typeof value === 'string'
              ? [key.slice(0, -5), JSON.parse(value)]
              : [key, value],
          ),
        ),
      );
  }
  return {
    schemaVersion: 1,
    generatedAt: at.toISOString(),
    profile,
    units: {
      pain_level: 'out of 10',
      pain_before: 'out of 10',
      pain_after: 'out of 10',
      sleep_hours: 'hours',
      energy_level: 'out of 5',
      hydration_glasses: 'glasses',
      fetal_kicks: 'reported movements',
      dates: 'local calendar day in the source time zone',
      durationMs: 'milliseconds',
      elapsedMs: 'milliseconds',
      average_cycle_length: 'days',
      average_period_length: 'days',
      helped: '1 helpful, 0 unsure, -1 unhelpful',
      lab_results: 'individual report units',
    },
    sources: entries,
    setup: rows('profile_setup'),
    pregnancies: rows('pregnancies'),
    periods: rows('cycle_periods'),
    appointments: rows('appointments').map(({ occurrence, ...appointment }) => appointment),
    brief_selections: rows('brief_selections').map(({ digest, ...selection }) => selection),
    check_ins: rows('daily_logs'),
    care: rows('relief_sessions').map((row) => ({
      ...row,
      timer: careRecord(db, 'owner', String(row.id)),
    })),
    pattern_preferences: rows('pattern_choices').map(
      ({ event_id, review_id, ...choice }) => choice,
    ),
    pattern_sources: rows('pattern_sources'),
    conversations: rows('conversations'),
    conversation_reviews: rows('turn_reviews').map(({ listen_digest, speech_digest, ...row }) => ({
      ...row,
      transcribed: !!listen_digest,
      synthesized: !!speech_digest,
    })),
    conversation_choices: rows('conversation_choices').map(({ response_digest, ...row }) => ({
      ...row,
      outcome: JSON.parse(String(row.outcome)),
    })),
    conversation_evidence: rows('conversation_evidence'),
    reports: rows('medical_records').map((row) => {
      const record = store.records.get(String(row.id));
      if (!record || record.profile_id !== 'owner')
        throw new HTTPError(409, 'A report changed. Check your history.');
      const view = recordView(store, record);
      return {
        ...row,
        biomarkers: view.biomarkers_json,
        summary: view.summary,
        review_status: view.reviewStatus,
        source_version: view.sourceVersion,
        reviewed_at: view.reviewedAt,
        outdated: view.outdated,
      };
    }),
    documents: db
      .prepare(
        `SELECT source_id,version,filename,mime,sha256,parser,reported_date,length(original) AS bytes
      FROM report_documents WHERE profile_id='owner' ORDER BY source_id,version`,
      )
      .all(),
    box_sources: rows('box_sources').map(({ grant_id, ...source }) => source),
    brief_copies: rows('box_brief_parts'),
    box_locations: rows('box_locations').map(({ grant_id, revision, ...location }) => location),
    extractions: rows('report_extractions'),
    reviews: rows('report_reviews'),
    corrections: rows('entry_versions')
      .map((row) => ({
        ...row,
        source_id: String(row.source_id),
        revision: Number(row.revision),
        changed_at: String(row.changed_at),
        snapshot: row.snapshot,
      }))
      .sort((a, b) => a.changed_at.localeCompare(b.changed_at) || a.revision - b.revision),
    consent: rows('consent_events').map(({ destination, ...decision }) => decision),
    alert_preferences: rows('inbox_preferences').map(
      ({ category, enabled, revision, changed }) => ({
        category,
        enabled: enabled === 1,
        revision,
        changed_at: new Date(Number(changed)).toISOString(),
      }),
    ),
    alert_actions: rows('inbox_actions').map(
      ({ item_id, revision, action, requested_at, acted_at }) => ({
        item_id,
        revision,
        action,
        requested_at: new Date(Number(requested_at)).toISOString(),
        acted_at: new Date(Number(acted_at)).toISOString(),
      }),
    ),
    reminders: rows('reminders'),
  };
}

export type PortableHistory = ReturnType<typeof portableHistory>;

export function exportContents(db: DatabaseSync, kind: ExportFormat, at: Date) {
  const ownRead = !db.isTransaction;
  if (ownRead) db.exec('BEGIN');
  let data: PortableHistory;
  try {
    data = portableHistory(db, at);
  } finally {
    if (ownRead) db.exec('ROLLBACK');
  }
  return Buffer.from(
    kind === 'json' ? JSON.stringify(data, null, 2) + '\n' : readableHistory(data),
  );
}

export class ExportLedger {
  constructor(readonly registry: Pick<AccessRegistry, 'db' | 'now'>) {
    registry.db.exec(`CREATE TABLE IF NOT EXISTS exports (
       id TEXT PRIMARY KEY,environment TEXT NOT NULL,device TEXT NOT NULL,operation TEXT NOT NULL,
       format TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,status TEXT NOT NULL,
       UNIQUE(environment,operation)
    ) STRICT;
    UPDATE exports SET status='expired' WHERE status='transferring';`);
    this.expire();
  }
  expire() {
    this.registry.db
      .prepare(
        "UPDATE exports SET status='expired' WHERE expires<=? AND status IN ('ready','transferring')",
      )
      .run(this.registry.now);
  }
  start(auth: RequestAuthority, body: unknown, key: string | undefined) {
    const input = z
      .strictObject({ operationId: operation, format: format.default('json') })
      .parse(body);
    if (key !== input.operationId)
      throw new HTTPError(422, 'Use the same request ID to retry an export.');
    auth.check();
    const { db, now } = this.registry;
    const id = transaction(db, () => {
      this.expire();
      const previous = db
        .prepare('SELECT id,format,device FROM exports WHERE environment=? AND operation=?')
        .get(auth.environment, digest(key));
      if (previous && (previous.format !== input.format || previous.device !== auth.device.id))
        throw new HTTPError(409, 'Another export uses this request ID.');
      if (previous) return String(previous.id);
      if (
        db
          .prepare(
            `SELECT 1 FROM exports WHERE environment=? AND device=? AND format=? AND status IN ('ready','transferring')`,
          )
          .get(auth.environment, auth.device.id, input.format)
      )
        throw new HTTPError(
          409,
          'An export in this format is still available on this device. Check your downloads.',
        );
      const id = randomUUID();
      db.prepare("INSERT INTO exports VALUES(?,?,?,?,?,?,?,'ready')").run(
        id,
        auth.environment,
        auth.device.id,
        digest(key),
        input.format,
        now,
        now + day,
      );
      return id;
    });
    return this.status(auth, id);
  }
  available(auth: RequestAuthority) {
    auth.check();
    this.expire();
    return this.registry.db
      .prepare(
        "SELECT * FROM exports WHERE environment=? AND device=? AND status IN ('ready','transferring') ORDER BY created DESC",
      )
      .all(auth.environment, auth.device.id)
      .map((row) => this.describe(exportRow.parse(row)));
  }
  private get(auth: RequestAuthority, id: string) {
    auth.check();
    this.expire();
    const row = this.registry.db
      .prepare('SELECT * FROM exports WHERE id=? AND environment=? AND device=?')
      .get(id, auth.environment, auth.device.id);
    if (!row) throw new HTTPError(404, 'Export unavailable on this device.');
    return exportRow.parse(row);
  }
  copies(auth: RequestAuthority) {
    auth.check();
    this.expire();
    return this.registry.db
      .prepare(
        "SELECT * FROM exports WHERE environment=? AND status IN ('transferring','retrieved') ORDER BY created DESC",
      )
      .all(auth.environment)
      .map((row) => {
        const item = exportRow.parse(row);
        return {
          format: item.format,
          createdAt: new Date(item.created).toISOString(),
          status: item.status,
        };
      });
  }
  status(auth: RequestAuthority, id: string) {
    return this.describe(this.get(auth, id));
  }
  private describe(row: z.infer<typeof exportRow>) {
    return {
      id: row.id,
      status: row.status,
      format: row.format,
      createdAt: new Date(row.created).toISOString(),
      expiresAt: new Date(row.expires).toISOString(),
    };
  }
  async download(
    auth: RequestAuthority,
    id: string,
    res: ServerResponse,
    prepare: (format: ExportFormat) => Buffer,
  ) {
    const row = this.get(auth, id);
    if (row.status !== 'ready')
      throw new HTTPError(
        row.status === 'transferring' ? 409 : 410,
        'This export is unavailable. Request a new copy if needed.',
      );
    const { db } = this.registry;
    const locked = db
      .prepare("UPDATE exports SET status='transferring' WHERE id=? AND status='ready'")
      .run(id);
    if (!locked.changes) throw new HTTPError(409, 'A download is already in progress.');
    const finalize = (status: 'ready' | 'retrieved' | 'expired') =>
      db
        .prepare("UPDATE exports SET status=? WHERE id=? AND status='transferring'")
        .run(status, id);
    let payload: Buffer | undefined;
    let finalChunk = false;
    try {
      payload = prepare(row.format);
      const json = row.format === 'json';
      const verify = () => {
        auth.check();
        if (this.registry.now >= row.expires) throw new HTTPError(410, 'The export expired.');
        if (!db.prepare("SELECT 1 FROM exports WHERE id=? AND status='transferring'").get(id))
          throw new HTTPError(410, 'This export changed. Request a new copy.');
      };
      verify();
      res.writeHead(200, {
        'Cache-Control': 'private, no-store',
        'Content-Type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
        'Content-Disposition':
          'attachment; filename="herspace-history.' + (json ? 'json' : 'txt') + '"',
        'Content-Length': payload.length,
      });
      res.flushHeaders();
      for (let start = 0; start < payload.length; start += 16384) {
        await setImmediate();
        if (res.destroyed) break;
        verify();
        const chunk = payload.subarray(start, start + 16384);
        if (start + chunk.length === payload.length) {
          finalChunk = true;
          await new Promise<void>((resolve) => {
            res.once('close', resolve);
            res.end(chunk, resolve);
          });
          break;
        }
        await new Promise<void>((resolve, reject) => {
          const close = () => resolve();
          res.once('close', close);
          res.write(chunk, (error) => {
            res.off('close', close);
            if (error) reject(error);
            else resolve();
          });
        });
      }
    } catch (error) {
      if (!res.headersSent) throw error;
      res.destroy();
    } finally {
      payload?.fill(0);
      finalize(
        res.writableFinished
          ? 'retrieved'
          : finalChunk || this.registry.now >= row.expires
            ? 'expired'
            : 'ready',
      );
    }
  }
}
