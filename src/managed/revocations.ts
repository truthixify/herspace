import { z } from 'zod';
import type { DeviceAccess, Enrollment } from './authorization.js';
import { revokeDestination, type PersonalRoutes } from './routing.js';

const work = z.object({
  session: z.uuid(),
  device: z.uuid(),
  destination: z.enum(['identity', 'owner']),
  attempts: z.int(),
  providerUser: z.string(),
  providerSession: z.string(),
  authenticated: z.int(),
  environment: z.uuid(),
});
export class Revocations {
  constructor(
    private accounts: DeviceAccess,
    private routes: PersonalRoutes,
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_revocations(
    session TEXT NOT NULL,device TEXT NOT NULL REFERENCES managed_devices(id), destination TEXT NOT NULL,
    due INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,until INTEGER,
    PRIMARY KEY(session,destination)
   ) STRICT;`);
  }
  private get db() {
    return this.accounts.ledger.db;
  }
  enqueue(device: Enrollment, identity: boolean) {
    const add = this.db.prepare(
      'INSERT OR IGNORE INTO session_revocations(session,device,destination,due,until) VALUES(?,?,?,?,?)',
    );
    add.run(device.session, device.id, 'owner', Date.now(), device.expires + 60000);
    if (identity) add.run(device.session, device.id, 'identity', Date.now(), null);
  }
  async flush(session?: string) {
    if (session) this.routes.disconnect(session);
    if (!this.db.isOpen) return;
    const jobs = this.db
      .prepare(
        `SELECT j.*,d.providerUser,d.providerSession,d.authenticated,d.environment
   FROM session_revocations j JOIN managed_devices d ON d.id=j.device
   WHERE j.due<=? AND (? IS NULL OR j.session=?) ORDER BY j.due LIMIT 8`,
      )
      .all(Date.now(), session ?? null, session ?? null);
    await Promise.all(
      jobs.map(async (item) => {
        const j = work.parse(item);
        const current = [j.session, j.destination];
        const changed = this.db
          .prepare(
            'UPDATE session_revocations SET due=?,attempts=attempts+1 WHERE session=? AND destination=? AND due<=?',
          )
          .run(Date.now() + 60000, ...current, Date.now());
        if (!changed.changes) return;
        try {
          const { provider, routes, ledger, attempts } = this.accounts;
          if (j.destination === 'owner') {
            if (Number(item.until) > Date.now()) {
              const row = ledger.lookup(attempts.subject(j.providerUser));
              if (!row || row.environment !== j.environment || !routes)
                throw new Error('Service unavailable.');
              await revokeDestination(routes, row, j.session);
            }
          } else {
            const identity = {
              user: j.providerUser,
              session: j.providerSession,
              authenticated: j.authenticated,
            };
            if (await provider.active(identity)) await provider.revoke(identity.session);
            if (await provider.active(identity)) throw new Error('Sign-out is still pending.');
          }
          if (this.db.isOpen)
            this.db
              .prepare(
                'DELETE FROM session_revocations WHERE session=? AND destination=? AND attempts=?',
              )
              .run(...current, j.attempts + 1);
        } catch {
          if (this.db.isOpen)
            this.db
              .prepare(
                'UPDATE session_revocations SET due=? WHERE session=? AND destination=? AND attempts=?',
              )
              .run(
                Date.now() + Math.min(3600000, 15000 * 2 ** Math.min(8, j.attempts)),
                ...current,
                j.attempts + 1,
              );
        }
      }),
    );
  }
  pending(session: string) {
    return !!this.db.prepare('SELECT 1 FROM session_revocations WHERE session=?').get(session);
  }
}
