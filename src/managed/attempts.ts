import { createHmac, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { digest, token } from '../access/sessions.js';
import { transaction } from '../storage/db.js';
import { HTTPError } from '../server/http.js';
import { challenge, verifiedUser, type HostedIdentity, type VerifiedUser } from './authkit.js';
import type { Settings } from './settings.js';

export const opaque = z.string().regex(/^[\w-]{43}$/);
export const purpose = z.enum([
  'start',
  'reconnect',
  'receipt',
  'retry',
  'endpoint',
  'revoke',
  'export',
  'remove',
  'closure',
]);
export type Purpose = z.infer<typeof purpose>;
export type Client = 'web' | 'ios' | 'android';
const binding = z.strictObject({ subject: z.string().min(1), device: z.uuid() });
export type Current = z.infer<typeof binding>;
export const startRequest = z.strictObject({
  purpose,
  operation: z.uuid(),
  installation: opaque,
  challenge: opaque,
  commitment: opaque.optional(),
});
export const pending = z.strictObject({ attempt: z.uuid(), verifier: opaque });
const attempts = z.object({
  id: z.uuid(),
  client: z.enum(['web', 'ios', 'android']),
  purpose,
  operation: z.uuid(),
  expected: z.string().nullable(),
  device: z.uuid().nullable(),
  issued: z.int(),
  expires: z.int(),
  challenge: opaque,
  result: z.enum([
    'waiting',
    'opened',
    'exchanging',
    'approved',
    'cancelled',
    'failed',
    'verified',
    'checked',
  ]),
  account: z.string().nullable(),
  providerUser: z.string().nullable(),
  providerSession: z.string().nullable(),
  authenticated: z.int().nullable(),
});
type Attempt = z.infer<typeof attempts>;
const denied = () =>
  new HTTPError(403, 'This verification is no longer valid. Start again on the same device.');
const minutes = 60_000;
const identityFor = (row: Attempt) =>
  verifiedUser.parse({
    user: row.providerUser,
    session: row.providerSession,
    authenticated: row.authenticated,
  });
export class Attempts {
  private readonly key: Buffer;
  private readonly deployment: string;
  constructor(
    private db: DatabaseSync,
    private c: Settings,
    private provider: HostedIdentity,
  ) {
    this.key = Buffer.from(c.HERSPACE_ACCESS_SECRET, 'base64url');
    this.deployment = this.mac(
      'configuration',
      'authkit',
      c.HERSPACE_ACCESS_ORIGIN,
      c.WORKOS_ISSUER,
      c.WORKOS_CLIENT_ID,
      c.WORKOS_ORG_ID,
    );
    db.exec(`CREATE TABLE IF NOT EXISTS identity_attempts(
     id TEXT PRIMARY KEY, deployment TEXT NOT NULL, client TEXT NOT NULL, installation TEXT NOT NULL UNIQUE,
     purpose TEXT NOT NULL, operation TEXT NOT NULL, challenge TEXT NOT NULL UNIQUE,
     expected TEXT, device TEXT, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
     launch TEXT UNIQUE, state TEXT UNIQUE, browser TEXT, result TEXT NOT NULL, reply TEXT UNIQUE,
     account TEXT,providerUser TEXT,providerSession TEXT,authenticated INTEGER, proof TEXT UNIQUE
   ) STRICT;
   CREATE INDEX IF NOT EXISTS identity_expiry ON identity_attempts(expires);
   CREATE TABLE IF NOT EXISTS verification_choices(
     attempt TEXT PRIMARY KEY REFERENCES identity_attempts(id) ON DELETE CASCADE, commitment TEXT NOT NULL
   ) STRICT;`);
    db.exec(
      'CREATE TABLE IF NOT EXISTS registry_binding(id INTEGER PRIMARY KEY CHECK(id=1), stamp TEXT NOT NULL) STRICT',
    );
    const stamp = this.mac('binding', c.WORKOS_ORG_ID);
    db.prepare('INSERT OR IGNORE INTO registry_binding VALUES(1,?)').run(stamp);
    if (!db.prepare('SELECT 1 FROM registry_binding WHERE stamp=?').get(stamp))
      throw new Error('The identity registry is assigned to another service.');
    this.expire();
  }
  private mac(...parts: string[]) {
    return createHmac('sha256', this.key).update(JSON.stringify(parts)).digest('base64url');
  }
  subject(user: string) {
    return this.mac('owner', this.c.WORKOS_ORG_ID, user);
  }
  deviceBinding(...parts: string[]) {
    return this.mac('device-owner-v1', this.deployment, ...parts);
  }
  rotation(binding: string, session: string, receipt: string) {
    const context = [this.deployment, binding, session, receipt];
    return {
      value: this.mac('device-access-v1', ...context),
      renewal: this.mac('device-renewal-v1', ...context),
    };
  }
  private verifier(id: string) {
    return this.mac('pkce', this.deployment, id);
  }
  expire() {
    this.db
      .prepare('DELETE FROM identity_attempts WHERE expires<=? OR deployment<>?')
      .run(Date.now(), this.deployment);
  }
  start(client: Client, data: z.infer<typeof startRequest>, current?: Current) {
    const statusOnly = data.purpose === 'receipt' || data.purpose === 'retry';
    const entry = data.purpose === 'start' || data.purpose === 'reconnect';
    if (!statusOnly && entry === !!current) throw denied();
    if (data.commitment && (entry || data.purpose === 'receipt' || data.purpose === 'revoke'))
      throw denied();
    const installation = this.mac('installation', client, data.installation);
    const attempt = randomUUID(),
      ticket = token(),
      now = Date.now(),
      expires = now + 10 * minutes;
    transaction(this.db, () => {
      this.expire();
      this.db.prepare('DELETE FROM identity_attempts WHERE installation=?').run(installation);
      if (Number(this.db.prepare('SELECT count(*) n FROM identity_attempts').get()?.n) >= 2048)
        throw new HTTPError(429, 'Please wait before signing in again.');
      if (this.db.prepare('SELECT 1 FROM identity_attempts WHERE challenge=?').get(data.challenge))
        throw denied();
      this.db
        .prepare(
          `INSERT INTO identity_attempts(id,deployment,client,installation,purpose,operation,challenge,expected,device,issued,expires,launch,result)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'waiting')`,
        )
        .run(
          attempt,
          this.deployment,
          client,
          installation,
          data.purpose,
          data.operation,
          data.challenge,
          current?.subject ?? null,
          current?.device ?? null,
          now,
          expires,
          digest(ticket),
        );
      if (data.commitment)
        this.db
          .prepare('INSERT INTO verification_choices VALUES(?,?)')
          .run(attempt, data.commitment);
    });
    return { attempt, ticket, expires };
  }
  launch(ticket: string, appleSession = false) {
    if (
      appleSession &&
      (!this.c.HERSPACE_RESTRICTED_MEMBER || this.c.HERSPACE_IOS_AUTH_SESSION !== 'restricted')
    )
      throw denied();
    // Hash the return mode with the browser secret so it cannot change at the callback.
    const state = token(),
      browser = (appleSession ? 'apple.' : '') + token();
    const row = this.db
      .prepare(
        `UPDATE identity_attempts SET state=?,browser=?,launch=NULL,result='opened'
     WHERE deployment=? AND launch=? AND result='waiting' AND expires>?
       AND (?=0 OR client='ios') RETURNING *`,
      )
      .get(
        digest(state),
        digest(browser),
        this.deployment,
        digest(ticket),
        Date.now(),
        Number(appleSession),
      );
    if (!row) throw denied();
    const a = attempts.parse(row);
    const url = this.provider.authorize({
      state,
      verifier: this.verifier(a.id),
    });
    const target = new URL(url);
    if (
      target.origin !== 'https://api.workos.com' ||
      target.pathname !== '/user_management/authorize' ||
      target.username ||
      target.password ||
      target.hash ||
      target.searchParams.getAll('provider').length !== 1 ||
      target.searchParams.get('provider') !== 'authkit' ||
      target.searchParams.get('state') !== state
    )
      throw denied();
    return { url, browser };
  }
  async callback(state: string, browser: string, code: string | undefined, cancelled: boolean) {
    const row = this.db
      .prepare(
        `UPDATE identity_attempts SET state=NULL,browser=NULL,result='exchanging'
     WHERE state=? AND browser=? AND deployment=? AND expires>? AND result='opened' RETURNING *`,
      )
      .get(digest(state), digest(browser), this.deployment, Date.now());
    if (!row) throw denied();
    const a = attempts.parse(row);
    let user: VerifiedUser | undefined;
    if (code && !cancelled) {
      try {
        const identity = await this.provider.exchange(code, this.verifier(a.id), a.issued);
        const checking = !!this.c.HERSPACE_STAGING_MEMBERS?.includes(identity.user);
        if (
          (!checking ||
            (!a.expected && !a.device && (a.purpose === 'reconnect' || a.purpose === 'start'))) &&
          (!a.expected || a.expected === this.subject(identity.user)) &&
          (await this.provider.active(identity, undefined, checking))
        )
          user = identity;
      } catch {
        user = undefined;
      }
    }
    return this.finish(a, user, cancelled);
  }
  private finish(a: Attempt, user: VerifiedUser | undefined, cancelled: boolean) {
    const reply = token();
    const now = Date.now();
    const expires = Math.min(
      a.expires,
      now + 2 * minutes,
      user ? user.authenticated * 1000 + 5 * minutes : Infinity,
    );
    const saved = this.db
      .prepare(
        `UPDATE identity_attempts SET result=?,reply=?,account=?,providerUser=?,providerSession=?,authenticated=?,expires=?
    WHERE id=? AND deployment=? AND expires>? AND result='exchanging'`,
      )
      .run(
        user ? 'approved' : cancelled ? 'cancelled' : 'failed',
        digest(reply),
        user ? this.subject(user.user) : null,
        user?.user ?? null,
        user?.session ?? null,
        user?.authenticated ?? null,
        expires,
        a.id,
        this.deployment,
        now,
      );
    if (!saved.changes || expires <= now) throw denied();
    return { client: a.client, reply };
  }
  cancel(client: Client, data: z.infer<typeof pending>) {
    this.db
      .prepare('DELETE FROM identity_attempts WHERE id=? AND client=? AND challenge=?')
      .run(data.attempt, client, challenge(data.verifier));
  }
  async signOutCheck(client: Client, value: string, current?: Current) {
    if (current || !this.c.HERSPACE_STAGING_MEMBERS) throw denied();
    const key = this.mac('sign-out-check', value);
    const row = this.db
      .prepare(
        `SELECT * FROM identity_attempts WHERE client=? AND deployment=?
      AND result='checked' AND proof=? AND account IS NULL AND device IS NULL AND expires>?`,
      )
      .get(client, this.deployment, key, Date.now());
    if (!row) throw denied();
    const attempt = attempts.parse(row);
    const user = identityFor(attempt);
    if (
      !this.c.HERSPACE_STAGING_MEMBERS.includes(user.user) ||
      user.user === this.c.HERSPACE_RESTRICTED_MEMBER
    )
      throw denied();
    await this.provider.revoke(user.session);
    this.db
      .prepare("DELETE FROM identity_attempts WHERE id=? AND result='checked' AND proof=?")
      .run(attempt.id, key);
    return { signedOut: true };
  }
  complete(client: Client, data: z.infer<typeof pending> & { reply: string }, current?: Current) {
    const proof = token(),
      now = Date.now();
    return transaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT * FROM identity_attempts WHERE deployment=? AND client=? AND id=? AND challenge=? AND reply=? AND expires>?`,
        )
        .get(
          this.deployment,
          client,
          data.attempt,
          challenge(data.verifier),
          digest(data.reply),
          now,
        );
      if (!row) throw denied();
      const a = attempts.parse(row);
      if (a.expected !== (current?.subject ?? null) || a.device !== (current?.device ?? null))
        throw denied();
      if (a.result !== 'approved' || !a.account) {
        this.cancel(client, data);
        return { result: a.result === 'cancelled' ? 'cancelled' : 'failed' } as const;
      }
      const identity = identityFor(a);
      const expires = Math.min(now + 2 * minutes, identity.authenticated * 1000 + 5 * minutes);
      if (expires <= now) throw denied();
      // A staging identity receives only a sign-out handle. It cannot enter a pairing or account flow.
      if (
        this.c.HERSPACE_RESTRICTED_MEMBER &&
        identity.user !== this.c.HERSPACE_RESTRICTED_MEMBER
      ) {
        if (
          current ||
          !this.c.HERSPACE_STAGING_MEMBERS?.includes(identity.user) ||
          (a.purpose !== 'start' && a.purpose !== 'reconnect') ||
          a.device ||
          a.expected
        )
          throw denied();
        const until = Math.min(
          now + 15 * minutes,
          Date.parse(this.c.offer?.HERSPACE_PILOT_END ?? ''),
        );
        if (!(until > now)) throw denied();
        this.db
          .prepare(
            "UPDATE identity_attempts SET result='checked',account=NULL,reply=NULL,proof=?,expires=? WHERE id=?",
          )
          .run(this.mac('sign-out-check', proof), until, a.id);
        return { result: 'checked', signOut: proof, expires: until } as const;
      }
      this.db
        .prepare(
          `UPDATE identity_attempts SET result='verified',reply=NULL,proof=?,expires=? WHERE id=?`,
        )
        .run(digest(proof), expires, a.id);
      return {
        result: 'verified',
        operation: a.operation,
        purpose: a.purpose,
        proof,
        expires,
      } as const;
    });
  }
  proof(
    client: Client,
    value: string | undefined,
    intent: Purpose,
    operation: string,
    current?: Current,
    consume = true,
    commitment?: string,
  ) {
    if (!opaque.safeParse(value).success || !value) throw denied();
    return transaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT * FROM identity_attempts WHERE deployment=? AND client=? AND proof=? AND result='verified' AND expires>? AND purpose=? AND operation=?`,
        )
        .get(this.deployment, client, digest(value), Date.now(), intent, operation);
      if (!row) throw denied();
      const a = attempts.parse(row);
      if (
        !a.account ||
        a.device !== (current?.device ?? null) ||
        a.expected !== (current?.subject ?? null) ||
        (current && a.account !== current.subject)
      )
        throw denied();
      const choice = this.db
        .prepare('SELECT commitment FROM verification_choices WHERE attempt=?')
        .get(a.id);
      if (choice?.commitment !== commitment) throw denied();
      if (consume) this.db.prepare('DELETE FROM identity_attempts WHERE id=?').run(a.id);
      return {
        subject: a.account,
        identity: identityFor(a),
        issued: a.issued,
        expires: a.expires,
        attempt: a.id,
        pairing: this.mac('pair', a.id, a.account, a.operation, a.client, value),
      };
    });
  }
}
