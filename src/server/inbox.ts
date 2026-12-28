import { z } from 'zod';
import { inboxChoices, categories, type InboxPage, type Destination } from '../domain/inbox.js';
import { deliveryItem } from '../domain/delivery.js';
import { lastSchedule } from '../domain/schedule.js';
import { outsideQuiet } from '../domain/wall-time.js';
import { transaction } from '../storage/db.js';
import { bumpSchedule } from '../storage/episodes.js';
import { optionsFor, preference } from '../storage/inbox.js';
import { fingerprint } from '../storage/preparation.js';
import { applyAcknowledgement, type Scope } from './actions.js';
import { currentAlerts, type Audience } from './alerts.js';
import { HTTPError } from './http.js';
import { oncePerEvent, type Capture } from './receipts.js';

const page = z.strictObject({
  cursor: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  after: z.uuid().optional(),
});
const resolve = z.strictObject({
  marker: deliveryItem.shape.marker,
  revision: z.int().positive().optional(),
});
const edit = z.strictObject({
  category: categories,
  revision: z.int().nonnegative(),
  enabled: z.boolean(),
});
const request = z.strictObject({
  revision: z.int().positive(),
  action: inboxChoices,
  snoozeMinutes: z.int().min(1).max(1440).optional(),
});
const stale = () =>
  new HTTPError(409, 'This update has changed or is no longer available. Refresh your inbox.');
const when = (value: number) => new Date(value).toISOString();

type Reader = Pick<Scope, 'db' | 'profile' | 'store' | 'now'>;
export function openInbox(scope: Reader, audience: Audience, params: URLSearchParams): InboxPage {
  const args = page.parse(Object.fromEntries(params));
  const { db, profile, now } = scope;
  return transaction(db, () => {
    const items = currentAlerts(scope, audience).map((entry) => entry.item);
    const preferences = optionsFor(db, profile.id);
    const cursor = fingerprint(
      audience.device,
      preferences,
      items.map(({ id, revision, openedAt }) => [id, revision, openedAt]),
    );
    const offset = args.after ? items.findIndex((item) => item.id === args.after) + 1 : 0;
    if (args.after && (!offset || args.cursor !== cursor)) throw stale();
    const selected = items.slice(offset, offset + 40);
    const next = lastSchedule(db, profile.id)?.items.find(
      (item) => !item.device || item.device === audience.device,
    );
    const wake = outsideQuiet(profile, now.toISOString());
    const upcoming = [...items.map((i) => i.expiresAt), next?.dueAt, wake].filter(
      (d): d is string => !!d && d > now.toISOString(),
    );
    return {
      items: selected,
      total: items.length,
      preferences,
      cursor,
      after: offset + selected.length < items.length ? selected.at(-1)!.id : null,
      next: upcoming.sort()[0] ?? null,
    };
  });
}
export function resolveAlert(scope: Reader, audience: Audience, raw: unknown) {
  const { marker, revision } = resolve.parse(raw);
  return transaction(scope.db, () => {
    const found = currentAlerts(scope, audience).find(
      ({ item }) =>
        item.marker === marker && (revision === undefined || item.revision === revision),
    );
    if (!found) throw stale();
    return found.item;
  });
}

export function setPreference(scope: Scope, raw: unknown, capture?: Capture) {
  if (!capture) throw new HTTPError(422, 'Include a save reference.');
  const data = edit.parse(raw);
  const { category, enabled, revision } = data;
  const { db, profile, events, now } = scope;
  const id = 'preferences:' + category;
  const { receipt } = oncePerEvent(
    scope,
    'preference',
    data,
    capture,
    () => {
      const current = preference(db, profile.id, category);
      if (current.revision !== revision || current.enabled === enabled) throw stale();
      db.prepare(
        `INSERT INTO inbox_preferences VALUES(?,?,?,?,?) ON CONFLICT(profile_id,category)
      DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,changed=excluded.changed`,
      ).run(profile.id, category, Number(enabled), revision + 1, now.getTime());
      bumpSchedule(db, profile.id);
      return { id, value: true, receiptRevision: revision + 1 };
    },
    () => true,
  );
  if (!receipt.replayed) events.emit({ profileId: profile.id, type: 'history_changed' });
  return { preferences: optionsFor(db, profile.id), receipt };
}
type Result = { actedAt: string; destination?: Destination };
export function actOnAlert(
  scope: Scope,
  audience: Audience,
  id: string,
  raw: unknown,
  capture?: Capture,
) {
  if (!capture) throw new HTTPError(422, 'Include a save reference.');
  const { db, profile, now, events } = scope;
  const data = request.parse(raw);
  const { revision, action, snoozeMinutes } = data;
  if ((action === 'snooze') !== (snoozeMinutes !== undefined))
    throw new HTTPError(422, 'Choose a snooze interval.');
  const current = () => {
    const row = currentAlerts(scope, audience).find(
      ({ item }) => item.id === id && item.revision === revision && item.actions.includes(action),
    );
    if (!row) throw stale();
    return row;
  };
  const { value, receipt } = oncePerEvent<Result>(
    scope,
    'inbox',
    { ...data, id },
    capture,
    () => {
      const entry = current();
      const at = now.getTime();
      if (entry.reminder && action !== 'open')
        applyAcknowledgement(scope, entry.reminder, snoozeMinutes, capture);
      db.prepare(`INSERT INTO inbox_actions VALUES(?,?,?,?,?,?,?,?)`).run(
        profile.id,
        capture.clientEventId,
        id,
        revision,
        action,
        Date.parse(capture.occurredAt),
        at,
        audience.device,
      );
      if (action === 'open')
        db.prepare(
          'UPDATE inbox_items SET opened=coalesce(opened,?) WHERE profile_id=? AND id=? AND revision=?',
        ).run(at, profile.id, id, revision);
      else
        db.prepare(
          'UPDATE inbox_items SET retired=? WHERE profile_id=? AND id=? AND revision=?',
        ).run(at, profile.id, id, revision);
      return {
        id,
        receiptRevision: revision,
        value: {
          actedAt: when(at),
          destination: action === 'open' ? entry.destination : undefined,
        },
      };
    },
    () => {
      const row = db
        .prepare(
          'SELECT acted_at FROM inbox_actions WHERE profile_id=? AND event_id=? AND item_id=? AND revision=?',
        )
        .get(profile.id, capture.clientEventId, id, revision);
      if (!row) return;
      return {
        actedAt: when(Number(row.acted_at)),
        destination: action === 'open' ? current().destination : undefined,
      };
    },
  );
  if (!receipt.replayed) events.emit({ type: 'history_changed', profileId: profile.id });
  return { ...value, revision, action, receipt };
}
