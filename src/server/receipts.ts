import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { schemas, type Profile } from '../storage/repositories.js';
import { HTTPError } from './http.js';

const envelope = z.object({
  clientEventId: z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/),
  occurredAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString()),
  timeZone: schemas.profile.shape.timezone.refine((zone) => !/^[-+]/.test(zone)),
  episodeId: z.string().min(1).max(128).nullable().optional(),
  origin: z.enum(['web', 'ios', 'android']).default('web'),
});
export type Capture = z.infer<typeof envelope>;
const parsed = z.record(z.string(), z.unknown());
export function capturedWrite(req: IncomingMessage, body: unknown, now: Date) {
  const input = parsed.parse(body);
  const key = req.headers['idempotency-key'];
  const fields = Object.keys(envelope.shape);
  if (
    !key &&
    !fields.some((name) => name in input) &&
    req.headers['x-herspace-client'] === 'web-0.1'
  )
    return { data: input, capture: undefined };
  const result = envelope.safeParse(input);
  if (!result.success || result.data.clientEventId !== key)
    throw new HTTPError(
      422,
      'Include the original event ID, capture time, time zone and matching request key.',
    );
  if (Date.parse(result.data.occurredAt) > now.getTime() + 300000)
    throw new HTTPError(422, 'Check the time on this device before saving.');
  return {
    capture: result.data,
    data: Object.fromEntries(Object.entries(input).filter(([name]) => !fields.includes(name))),
  };
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))
        .map(([key, item]) => [key, ordered(item)]),
    );
  return value;
}

type Context = { db: DatabaseSync; profile: Profile; now: Date };
export function oncePerEvent<T>(
  { db, profile, now }: Context,
  operation: string,
  data: unknown,
  capture: Capture | Pick<Capture, 'clientEventId'> | undefined,
  write: () => { id: string; value: T; existing?: boolean; receiptRevision?: number },
  recover: (id: string) => T | undefined,
) {
  return transaction(db, () => {
    const key = capture?.clientEventId;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(ordered({ operation, capture, data })))
      .digest('hex');
    const previous = key
      ? db
          .prepare('SELECT * FROM write_receipts WHERE profile_id=? AND event_id=?')
          .get(profile.id, key)
      : undefined;
    if (previous) {
      if (
        previous.removed ||
        previous.fingerprint !== fingerprint ||
        previous.operation !== operation
      )
        throw new HTTPError(
          409,
          'This event was removed or its contents changed. Review the saved entry before continuing.',
        );
      const id = String(previous.source_id);
      const source = db
        .prepare('SELECT revision,removed_at FROM entry_sources WHERE profile_id=? AND source_id=?')
        .get(profile.id, id);
      if (source && (source.removed_at || source.revision !== previous.source_revision))
        throw new HTTPError(
          operation === 'correction' ? 412 : 409,
          'The saved version has changed. Review your history.',
        );
      const value = recover(id);
      if (!value) throw new HTTPError(409, 'This entry is no longer available.');
      return {
        value,
        receipt: {
          clientEventId: key,
          entryId: id,
          receivedAt: String(previous.received_at),
          revision: Number(previous.source_revision),
          replayed: true,
        },
      };
    }
    const { id, value, existing, receiptRevision } = write();
    const receivedAt = now.toISOString();
    if (
      !existing &&
      capture &&
      'occurredAt' in capture &&
      ['log', 'period', 'start', 'setup'].includes(operation)
    ) {
      db.prepare(
        "UPDATE entry_sources SET occurred_at=?,received_at=?,time_zone=?,origin=?,local_date=CASE WHEN kind='care' THEN herspace_day(?,?) ELSE local_date END WHERE profile_id=? AND source_id=?",
      ).run(
        capture.occurredAt,
        receivedAt,
        capture.timeZone,
        capture.origin,
        capture.occurredAt,
        capture.timeZone,
        profile.id,
        id,
      );
    }
    const revision =
      receiptRevision ??
      Number(
        db
          .prepare('SELECT revision FROM entry_sources WHERE profile_id=? AND source_id=?')
          .get(profile.id, id)?.revision ?? 1,
      );
    if (key)
      db.prepare('INSERT INTO write_receipts VALUES(?,?,?,?,?,?,?,0)').run(
        profile.id,
        key,
        operation,
        fingerprint,
        id,
        revision,
        receivedAt,
      );
    return {
      value,
      receipt: { clientEventId: key ?? null, entryId: id, receivedAt, revision, replayed: false },
    };
  });
}
