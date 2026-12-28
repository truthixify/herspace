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
export function exportContents(db: DatabaseSync, kind: ExportFormat, at: Date) {
  const store = repositories(db);
  const profile = store.profiles.get('owner');
  if (!profile) throw new HTTPError(404, 'Your space is unavailable.');
  const entries = db
    .prepare(
      "SELECT * FROM entry_sources WHERE profile_id='owner' AND removed_at IS NULL ORDER BY local_date,occurred_at,source_id",
    )
    .all();
  function rows(table: string) {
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
  const data = {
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
    reports: rows('medical_records'),
    box_sources: rows('box_sources').map(({ grant_id, ...source }) => source),
    brief_copies: rows('box_brief_parts'),
    box_locations: rows('box_locations').map(({ grant_id, revision, ...location }) => location),
    extractions: rows('report_extractions'),
    reviews: rows('report_reviews'),
    corrections: rows('entry_versions'),
    consent: rows('consent_events'),
    reminders: rows('reminders'),
  };
  if (kind === 'json') return Buffer.from(JSON.stringify(data, null, 2) + '\n');
  const lines = [
    'HerSpace • Private health history',
    [profile.display_name, profile.timezone].filter(Boolean).join(' · '),
    'Prepared ' + data.generatedAt,
    'Keep this file private. It contains sensitive records and previous versions.',
    '',
  ];
  function readable(value: unknown, level = 0) {
    if (!value || typeof value !== 'object') return String(value ?? '—');
    const block: string[] = [];
    for (const [label, item] of Object.entries(value)) {
      if (item === null || item === '') continue;
      const key = label.replaceAll('_', ' ');
      const nested = typeof item === 'object';
      block.push(
        '  '.repeat(level) + key + '  ' + (nested ? '\n' : '') + readable(item, level + 1),
      );
    }
    return block.join('\n');
  }
  for (const [title, values] of Object.entries(data)) {
    if (title === 'generatedAt') continue;
    lines.push(title.replaceAll('_', ' ').toUpperCase());
    if (!Array.isArray(values)) lines.push(readable(values));
    else if (!values.length) lines.push('No entries.');
    else for (const value of values) lines.push(readable(value), '');
    lines.push('');
  }
  return Buffer.from(lines.join('\n'));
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
    const { db, now } = this.registry;
    const previous = db
      .prepare('SELECT id,format,device FROM exports WHERE environment=? AND operation=?')
      .get(auth.environment, digest(key));
    if (previous && (previous.format !== input.format || previous.device !== auth.device.id))
      throw new HTTPError(409, 'Another export uses this request ID.');
    const id = previous ? String(previous.id) : randomUUID();
    if (!previous)
      db.prepare("INSERT INTO exports VALUES(?,?,?,?,?,?,?,'ready')").run(
        id,
        auth.environment,
        auth.device.id,
        digest(key),
        input.format,
        now,
        now + day,
      );
    return this.status(auth, id);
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
    const row = this.get(auth, id);
    return {
      id,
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
      if (!res.destroyed) {
        verify();
        await new Promise<void>((resolve) => {
          res.once('close', resolve);
          res.end(resolve);
        });
      }
    } catch (error) {
      if (!res.headersSent) throw error;
      res.destroy();
    } finally {
      payload?.fill(0);
      finalize(
        res.writableFinished ? 'retrieved' : this.registry.now >= row.expires ? 'expired' : 'ready',
      );
    }
  }
}
