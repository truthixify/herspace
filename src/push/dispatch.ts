import { latestActivity } from '../managed/activity.js';
import { randomUUID } from 'node:crypto';
import { readServiceJson } from '../connectors/response.js';
import { deliveryPage, type DeliveryItem } from '../domain/delivery.js';
import { accepted, enrolled, type DeviceAccess } from '../managed/authorization.js';
import { dispatch, verifyDestination } from '../managed/routing.js';
import { transaction } from '../storage/db.js';
import type { Provider, Result } from './provider.js';
import { createDeliveryTables, pruneDelivery, recordChannel } from './registry.js';
import { channels, destination, unseal } from './target.js';

export class Dispatcher {
  private readonly providers: Map<string, Provider>;
  private readonly db;
  constructor(
    private accounts: DeviceAccess,
    private key: Buffer,
    providers: Provider[],
  ) {
    this.db = accounts.ledger.db;
    this.providers = new Map(providers.map((p) => [p.channel, p]));
    if (
      !accounts.routes ||
      key.length !== 32 ||
      !providers.length ||
      this.providers.size !== providers.length
    )
      throw new Error('Configure the private dispatcher.');
    createDeliveryTables(this.db);
    this.ready();
  }
  ready() {
    for (const provider of this.providers.values())
      recordChannel(this.db, this.key, provider.channel, provider.applicationKey);
    pruneDelivery(this.db);
    this.db
      .prepare(
        "UPDATE delivery_receipts SET status='unknown' WHERE status='pending' AND dispatched<?",
      )
      .run(Date.now() - 90000);
  }
  close() {
    for (const provider of this.providers.values()) provider.close?.();
  }
  private claim() {
    const now = Date.now();
    const clients = Object.keys(channels).filter((k) =>
      this.providers.has(channels[k as keyof typeof channels]),
    );
    return this.db
      .prepare(
        `UPDATE delivery_devices SET lease=?,until=? WHERE device=(
      SELECT e.device FROM delivery_devices e JOIN managed_devices d ON d.id=e.device
      JOIN allocations a ON a.environment=d.environment
      WHERE e.status='enabled' AND e.due<=? AND e.until<=? AND d.revoked IS NULL AND d.expires>?
        AND a.status='ready' AND a.end>? AND d.client IN (SELECT value FROM json_each(?))
      ORDER BY e.due,e.device LIMIT 1) RETURNING *`,
      )
      .get(randomUUID(), now + 90000, now, now, now, now, JSON.stringify(clients));
  }
  async work(stop?: AbortSignal) {
    stop?.throwIfAborted();
    const row = this.claim();
    if (!row) return false;
    const id = String(row.device),
      version = Number(row.version),
      lease = String(row.lease),
      since = Number(row.since);
    const accounts = this.accounts,
      config = accounts.routes!,
      db = this.db;
    const signal = AbortSignal.any([AbortSignal.timeout(60000), ...(stop ? [stop] : [])]);
    try {
      const device = enrolled.parse(db.prepare('SELECT * FROM managed_devices WHERE id=?').get(id));
      const subject = accounts.attempts.subject(device.providerUser);
      const owner = accepted(accounts.ledger.lookup(subject), config);
      const address = unseal(this.key, new Uint8Array(row.address as Uint8Array), id, version);
      const provider = this.providers.get(address.channel);
      if (
        !provider ||
        device.environment !== owner.environment ||
        channels[device.client] !== address.channel ||
        destination(this.key, address) !== row.hash
      )
        throw new Error('Delivery assignment changed.');
      const current = () => {
        signal.throwIfAborted();
        const assignment = accepted(accounts.ledger.lookup(subject), config);
        if (
          owner.job !== assignment.job ||
          assignment.owner !== owner.owner ||
          assignment.environment !== owner.environment ||
          assignment.sprite !== owner.sprite ||
          assignment.url !== owner.url ||
          !db
            .prepare(
              `SELECT 1 FROM delivery_devices e JOIN managed_devices d ON d.id=e.device
           WHERE e.device=? AND e.version=? AND e.status='enabled' AND e.lease=? AND e.until>? AND d.session=? AND d.environment=?
            AND d.expires>? AND d.revoked IS NULL AND d.digest IS NOT NULL`,
            )
            .get(id, version, lease, Date.now(), device.session, owner.environment, Date.now())
        )
          throw new Error('Registration changed.');
      };
      current();
      await verifyDestination(config, owner, signal, db);
      async function read(options: { after?: string; confirm?: string }) {
        current();
        const data = Buffer.from(
          JSON.stringify({
            device: id,
            since,
            activity: latestActivity(db, device.environment),
            ...options,
          }),
        );
        const reply = await dispatch(
          config,
          owner,
          {
            method: 'POST',
            path: '/internal/delivery',
            headers: { 'content-type': 'application/json' },
            body: data,
          },
          'control',
          signal,
        );
        if (reply.status !== 200) {
          await reply.body?.cancel().catch(() => undefined);
          throw new Error('No update available.');
        }
        const page = deliveryPage.parse(await readServiceJson(reply, 16384));
        current();
        return page;
      }
      function prior(marker: string) {
        return db
          .prepare('SELECT * FROM delivery_receipts WHERE device=? AND marker=?')
          .get(id, marker);
      }
      function save(item: DeliveryItem, ref: string, local: boolean) {
        return (
          db
            .prepare(
              `INSERT INTO delivery_receipts(device,marker,revision,version,ref,due,expires,status,attempts,dispatched)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device,marker) DO UPDATE SET version=excluded.version,
          status=excluded.status,attempts=delivery_receipts.attempts+excluded.attempts,retry=NULL,dispatched=excluded.dispatched,
          answered=NULL,expires=excluded.expires WHERE delivery_receipts.status='retry' AND delivery_receipts.retry<=?
          AND delivery_receipts.attempts<3 AND delivery_receipts.ref=excluded.ref`,
            )
            .run(
              id,
              item.marker,
              item.revision,
              version,
              ref,
              item.due,
              item.expires,
              local ? 'local' : 'pending',
              local ? 0 : 1,
              local ? null : Date.now(),
              Date.now(),
            ).changes === 1
        );
      }
      let next = Date.now() + 86400000;
      async function send(candidate: DeliveryItem, route: Provider) {
        const stored = prior(candidate.marker);
        if (stored && stored.status !== 'retry') return;
        if (stored && Number(stored.retry) > Date.now()) {
          next = Math.min(next, Number(stored.retry));
          return;
        }
        if (
          candidate.due < since ||
          candidate.due > Date.now() ||
          candidate.expires <= Date.now() + 1000
        )
          return;
        const ref = stored ? String(stored.ref) : randomUUID();
        if (candidate.local) {
          save(candidate, ref, true);
          return;
        }
        const sendNow = await route.prepare(address, signal);
        current();
        await accounts.confirm({
          user: device.providerUser,
          session: device.providerSession,
          authenticated: device.authenticated,
        });
        const live = await read({ confirm: candidate.marker });
        const item = live.items.find(
          (i) =>
            i.marker === candidate.marker &&
            i.revision === candidate.revision &&
            i.due === candidate.due,
        );
        if (!item || item.expires <= Date.now() + 1000) return;
        if (item.local) {
          save(item, ref, true);
          return;
        }
        let sent = false;
        const permit = () =>
          transaction(db, () => {
            current();
            if (sent || Date.now() + 1000 >= item.expires || !save(item, ref, false))
              throw new Error('No eligible update.');
            sent = true;
          });
        let result: Result;
        try {
          result = await sendNow({ reference: ref, expires: item.expires }, permit);
        } catch (error) {
          if (!sent) throw error;
          result = { outcome: 'unknown' };
        }
        if (!sent) throw new Error('No dispatch receipt.');
        const now = Date.now();
        transaction(db, () => {
          const attempts = Number(prior(item.marker)?.attempts ?? 3);
          let status = result.outcome;
          let retry: number | null = null;
          if (status === 'retry') {
            const due = Math.max(now + 60000 * 2 ** (attempts - 1), result.retryAt ?? 0);
            if (attempts >= 3 || due >= item.expires) status = 'failed';
            else {
              retry = due;
              next = Math.min(next, due);
            }
          }
          db.prepare(
            `UPDATE delivery_receipts SET status=?,retry=?,answered=? WHERE device=? AND marker=? AND version=? AND ref=? AND status='pending'`,
          ).run(status, retry, now, id, item.marker, version, ref);
          if (status === 'lost')
            db.prepare(
              `UPDATE delivery_devices SET version=version+1,status='lost',address=NULL,hash=NULL,
            changed=?,lease=NULL,until=0 WHERE device=? AND version=?`,
            ).run(now, id, version);
        });
      }
      let after: string | undefined;
      do {
        const page = await read({ after });
        if (page.next !== null) next = Math.min(next, Math.max(Date.now() + 1000, page.next));
        for (const item of page.items) {
          current();
          await send(item, provider);
        }
        if (page.after && after && page.after <= after) throw new Error('Delivery window changed.');
        after = page.after;
      } while (after);
      db.prepare(
        'UPDATE delivery_devices SET due=?,failures=0,until=0,lease=NULL WHERE device=? AND lease=?',
      ).run(next, id, lease);
    } catch {
      const delay = Math.min(3600000, 15000 * 2 ** Math.min(8, Number(row.failures)));
      db.prepare(
        'UPDATE delivery_devices SET due=?,failures=failures+1,until=0,lease=NULL WHERE device=? AND lease=?',
      ).run(Date.now() + delay, id, lease);
    }
    return true;
  }
}
