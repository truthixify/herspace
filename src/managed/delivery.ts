import { latestActivity } from './activity.js';
import { deliveryPage } from '../domain/delivery.js';
import { readServiceJson } from '../connectors/response.js';
import { dispatch, verifyDestination } from './routing.js';
import type { RoutingSettings } from './settings.js';
import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { HTTPError, jsonBody } from '../server/http.js';
import { transaction } from '../storage/db.js';
import type { Access } from './authorization.js';
import {
  channels,
  destination,
  keyStamp,
  p256,
  seal,
  target,
  unseal,
  type Channel,
} from '../push/target.js';
function enabled(db: DatabaseSync, key: Buffer | undefined, channel: Channel) {
  if (!key) return;
  const row = db
    .prepare('SELECT * FROM delivery_channels WHERE channel=? AND checked>? AND checked<=?')
    .get(channel, Date.now() - 90000, Date.now() + 5000);
  if (!row || row.stamp !== keyStamp(key, 'channel|' + channel + '|' + row.application_key)) return;
  return {
    channel,
    applicationKey: channel === 'web-push' ? p256.parse(row.application_key) : null,
  };
}
const version = z.int().nonnegative();
const changed = () => new HTTPError(409, 'Check your current notification settings and try again.');
const denied = () => new HTTPError(403, 'Open settings on this device.');
const observed = z.strictObject({ reference: z.uuid(), event: z.enum(['observed', 'opened']) });
export async function manageDelivery(
  req: IncomingMessage,
  grant: Access,
  db: DatabaseSync,
  key: Buffer | undefined,
  id: string,
  routes?: RoutingSettings,
) {
  const { device } = grant;
  if (id !== device.id) throw denied();
  const channel = channels[device.client];
  const read = () => db.prepare('SELECT * FROM delivery_devices WHERE device=?').get(id);
  const state = () => {
    const row = read();
    const route = enabled(db, key, channel);
    return {
      channel,
      configured: !!route,
      applicationKey: route?.applicationKey ?? null,
      version: Number(row?.version ?? 0),
      status: row?.status ?? 'off',
      registeredAt: row?.status === 'enabled' ? new Date(Number(row.changed)).toISOString() : null,
    };
  };
  if (req.method === 'GET') return state();
  const body = await jsonBody(req);
  grant.check();
  const now = Date.now();
  if (req.method === 'POST') {
    const { reference, event } = observed.parse(body);
    const current = read();
    if (current?.status !== 'enabled') return { current: false };
    const entry = db
      .prepare(
        `UPDATE delivery_receipts SET
         observed=CASE WHEN ?='observed' THEN coalesce(observed,?) ELSE observed END,
         tapped=CASE WHEN ?='opened' THEN coalesce(tapped,?) ELSE tapped END
       WHERE device=? AND ref=? AND due>=? AND dispatched IS NOT NULL AND status IN ('pending','accepted','unknown')
       RETURNING expires,marker,revision,version`,
      )
      .get(event, now, event, now, id, reference, Number(current.since));
    if (!routes || !entry || entry.version !== current.version || Number(entry.expires) <= now)
      return { current: false };
    const signal = AbortSignal.timeout(12000);
    await verifyDestination(routes, grant.allocation, signal, db);
    grant.check();
    const reply = await dispatch(
      routes,
      grant.allocation,
      {
        method: 'POST',
        path: '/internal/delivery',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            device: id,
            since: current.since,
            activity: latestActivity(db, device.environment),
            confirm: entry.marker,
          }),
        ),
      },
      'control',
      signal,
    );
    if (reply.status !== 200) {
      await reply.body?.cancel().catch(() => undefined);
      throw new HTTPError(503, 'Reopen your updates.');
    }
    const page = deliveryPage.parse(await readServiceJson(reply, 16384));
    grant.check();
    if (
      read()?.version !== current.version ||
      Number(entry.expires) <= Date.now() ||
      !page.items.some(
        (item) =>
          item.marker === entry.marker &&
          item.revision === entry.revision &&
          item.expires > Date.now(),
      )
    )
      return { current: false };
    return { current: true, marker: entry.marker, revision: entry.revision };
  }
  return transaction(db, () => {
    grant.check();
    const current = read();
    const prior = Number(current?.version ?? 0);
    if (req.method === 'DELETE') {
      const data = z.strictObject({ version }).parse(body);
      if (!current || current.status === 'off') return state();
      if (data.version !== prior) throw changed();
      db.prepare(
        `UPDATE delivery_devices SET status='off',version=version+1,address=NULL,hash=NULL,
       changed=?,lease=NULL,until=0 WHERE device=?`,
      ).run(now, id);
      return state();
    }
    if (req.method !== 'PUT') throw new HTTPError(405, 'Unsupported action.');
    const data = z.strictObject({ version, registration: target }).parse(body);
    if (data.registration.channel !== channel) throw denied();
    if (!key || !enabled(db, key, channel))
      throw new HTTPError(503, 'New alerts are unavailable. Check your updates in HerSpace.');
    const hash = destination(key, data.registration);
    if (
      current?.hash === hash &&
      current.address instanceof Uint8Array &&
      JSON.stringify(unseal(key, current.address, id, prior)) === JSON.stringify(data.registration)
    )
      return state();
    if (data.version !== prior) throw changed();
    if (db.prepare('SELECT 1 FROM delivery_devices WHERE hash=? AND device<>?').get(hash, id))
      throw changed();
    const blob = seal(key, data.registration, id, prior + 1);
    const since = current?.status === 'enabled' ? Number(current.since) : now;
    db.prepare(
      `INSERT INTO delivery_devices(device,version,status,address,hash,since,changed,due)
     VALUES(?,?,'enabled',?,?,?,?,0)
     ON CONFLICT(device) DO UPDATE SET version=excluded.version,status='enabled',address=excluded.address,
     hash=excluded.hash,since=excluded.since,changed=excluded.changed,due=0,lease=NULL,until=0,failures=0`,
    ).run(id, prior + 1, blob, hash, since, now);
    return state();
  });
}
