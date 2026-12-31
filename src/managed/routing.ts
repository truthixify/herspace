import { transaction } from '../storage/db.js';
import { protectionRevision, registerPage } from '../access/removal-receipt.js';
import { invalidateDelivery } from '../push/registry.js';
import type { DatabaseSync } from 'node:sqlite';
import { scopeReceipt, stamp } from '../connectors/assignment.js';
import { applicationDigest } from '../personal/bundle.js';
import { ownerSchema } from '../storage/version.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { z } from 'zod';
import { HTTPError, payloadLimit, readBody } from '../server/http.js';
import { delegationField, sha, type Principal } from '../personal/delegation.js';
import type { Allocation } from '../provisioning/ledger.js';
import type { Client } from './attempts.js';
import type { RoutingSettings } from './settings.js';
import { accepted, DeviceAccess, unavailable, type Access } from './authorization.js';
import { signRequest } from './sign.js';

import { latestActivity } from './activity.js';

const routes = new Set([
  'GET /api/inbox',
  'POST /api/inbox/resolve',
  'PUT /api/inbox/preferences',
  'GET /api/state',
  'GET /api/events',
  'GET /api/consents',
  'GET /api/history',
  'GET /api/patterns',
  'GET /api/appointments',
  'POST /api/appointments',
  'GET /api/vault/brief-sources',
  'GET /api/relief/catalog',
  'GET /api/sprite/inspect',
  'GET /api/vault/records',
  'GET /api/vault/box',
  'POST /api/vault/folders',
  'POST /api/vault/import',
  'GET /api/exports',
  'GET /api/exports/available',
  'PUT /api/profile/setup',
  'PATCH /api/profile',
  'POST /api/periods',
  'POST /api/logs',
  'POST /api/safety/read',
  'POST /api/pregnancies',
  'POST /api/relief/sessions',
  'POST /api/reminders/applied',
  'POST /api/companion/chat',
  'POST /api/companion/voice',
  'POST /api/vault/upload',
  'POST /api/vault/local',
  'GET /api/vault/original',
  'POST /api/vault/sync',
  'POST /api/vault/visit-brief',
  'POST /api/exports',
  'POST /api/removals',
]);
const variable = [
  /^POST \/api\/inbox\/[a-f0-9-]{36}\/action$/,
  /^PATCH \/api\/conversations\/[a-f0-9-]{36}\/transcript$/,
  /^POST \/api\/conversations\/[a-f0-9-]{36}\/(?:reply|review)$/,
  /^PATCH \/api\/appointments\/[a-f0-9-]{36}$/,
  /^PATCH \/api\/patterns\/[a-f0-9]{64}$/,
  /^GET \/api\/operations\/[a-f0-9-]{36}$/,
  /^(?:PATCH|GET|DELETE) \/api\/history\/[a-z-]+\/[^/]+$/,
  /^PATCH \/api\/pregnancies\/[a-f0-9-]+$/,
  /^GET \/api\/consents\/[a-z-]+\/history$/,
  /^PUT \/api\/consents\/[a-z-]+$/,
  /^POST \/api\/reminders\/[^/]+\/ack$/,
  /^POST \/api\/vault\/records\/[^/]+\/review$/,
  /^GET \/api\/exports\/[a-f0-9-]+(?:\/download)?$/,
];
export function personalRoute(method: string | undefined, path: string) {
  const route = method + ' ' + path;
  return routes.has(route) || variable.some((re) => re.test(route));
}
const proofResponse = 'x-herspace-response';
const secretParameters =
  /^(?:authorization|token|access_token|session|secret|proof|identity|cookie|device|owner|scope|environment|url|endpoint|target)$/i;
function downstreamHeaders(req: IncomingMessage) {
  const headers: Record<string, string> = {};
  if (
    req.headers[delegationField] ||
    req.headers['content-encoding'] ||
    req.headers.range ||
    req.headers[proofResponse]
  )
    throw new HTTPError(400, 'Unsupported request headers.');
  for (const name of ['content-type', 'idempotency-key', 'if-match', 'x-herspace-client']) {
    const value = req.headers[name];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 256 || !value || value.includes(','))
      throw new HTTPError(400, 'Unsupported request headers.');
    if (name === 'x-herspace-client' && value !== 'web-0.1')
      throw new HTTPError(400, 'Unsupported client format.');
    headers[name] = value;
  }
  return headers;
}
type Transport = {
  method: string;
  path: string;
  body: Uint8Array;
  headers: Record<string, string>;
};
export async function dispatch(
  config: RoutingSettings,
  row: Allocation,
  target: Transport,
  role: Principal | 'control',
  signal: AbortSignal,
) {
  accepted(
    row,
    config,
    role === 'control' && target.path === '/internal/hold'
      ? 'hold'
      : role === 'control' && ['/internal/rights', '/internal/revoke'].includes(target.path),
  );
  const signed = signRequest(
    config.key,
    { ...target, owner: row.owner, environment: row.environment },
    role,
  );
  const headers = {
    ...target.headers,
    authorization: 'Bearer ' + config.token,
    [delegationField]: signed,
    accept: 'application/json',
    'accept-encoding': 'identity',
  };
  const response = await fetch(row.url + target.path, {
    method: target.method,
    headers,
    body: target.body.length ? new Uint8Array(target.body) : undefined,
    redirect: 'error',
    signal,
    cache: 'no-store',
  }).catch(() => {
    throw unavailable();
  });
  if (
    response.redirected ||
    (response.status >= 300 && response.status < 400) ||
    (response.headers.has('content-encoding') &&
      response.headers.get('content-encoding') !== 'identity') ||
    ((typeof role !== 'string' ||
      [
        '/internal/binding',
        '/internal/rights',
        '/internal/connections',
        '/internal/audit-receipt',
        '/internal/qualification',
        '/internal/usage',
        '/internal/hold',
        '/internal/delivery',
      ].includes(target.path)) &&
      response.headers.get(proofResponse) !== sha(signed))
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw unavailable();
  }
  return response;
}
export async function smallResult(response: Response, limit = 2048) {
  const reader = response.body?.getReader();
  if (
    !reader ||
    response.status !== 200 ||
    !response.headers.get('content-type')?.startsWith('application/json')
  ) {
    await reader?.cancel().catch(() => undefined);
    throw unavailable();
  }
  const data = Buffer.alloc(limit);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > data.length) throw unavailable();
      data.set(value, size);
      size += value.byteLength;
    }
    return JSON.parse(data.toString('utf8', 0, size)) as unknown;
  } catch {
    await reader.cancel().catch(() => undefined);
    throw unavailable();
  }
}
export async function syncRemovalReceipts(
  config: RoutingSettings,
  row: Allocation,
  db: DatabaseSync,
  signal: AbortSignal,
  reported?: z.infer<typeof protectionRevision>,
) {
  const env = row.environment;
  const value = db
    .prepare('SELECT generation,revision FROM managed_protections WHERE environment=?')
    .get(env);
  const stored = value && protectionRevision.parse(value);
  let generation = stored?.generation ?? reported?.generation;
  let after = stored?.revision ?? 0;
  if (reported) {
    if (generation !== reported.generation || after > reported.revision) throw unavailable();
    if (stored && after === reported.revision) return;
    if (!stored && !reported.revision) {
      db.prepare('INSERT OR IGNORE INTO managed_protections VALUES(?,?,0)').run(
        env,
        reported.generation,
      );
      if (
        !db
          .prepare(
            'SELECT 1 FROM managed_protections WHERE environment=? AND generation=? AND revision=0',
          )
          .get(env, reported.generation)
      )
        throw unavailable();
      return;
    }
  }
  for (;;) {
    const response = await dispatch(
      config,
      row,
      {
        method: 'POST',
        path: '/internal/rights',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ action: 'register', after })),
      },
      'control',
      signal,
    );
    const page = registerPage.safeParse(await smallResult(response, 32768));
    if (!page.success) throw unavailable();
    const { position, entries, next } = page.data;
    generation ??= position.generation;
    if (
      position.generation !== generation ||
      position.revision < (reported?.revision ?? 0) ||
      next < after ||
      next > position.revision ||
      (next < position.revision && (entries.length !== 16 || entries.at(-1)?.version !== next))
    )
      throw unavailable();
    transaction(db, () => {
      let prior = after;
      for (const { receipt, operation, version } of entries) {
        if (version <= prior || version > next) throw unavailable();
        prior = version;
        db.prepare(
          `INSERT INTO managed_removals VALUES(?,?,?,?,?)
          ON CONFLICT(environment,id) DO UPDATE SET version=excluded.version,result=excluded.result
          WHERE excluded.version>managed_removals.version AND excluded.operation=managed_removals.operation`,
        ).run(env, receipt.id, operation, version, JSON.stringify(receipt));
        if (
          !db
            .prepare('SELECT 1 FROM managed_removals WHERE environment=? AND id=? AND operation=?')
            .get(env, receipt.id, operation)
        )
          throw unavailable();
      }
      if (
        !db
          .prepare(
            `INSERT INTO managed_protections VALUES(?,?,?) ON CONFLICT(environment) DO UPDATE
        SET revision=MAX(revision,excluded.revision) WHERE generation=excluded.generation`,
          )
          .run(env, position.generation, next).changes
      )
        throw unavailable();
    });
    if (next === position.revision) return;
    after = next;
  }
}
export async function verifyDestination(
  config: RoutingSettings,
  row: Allocation,
  signal: AbortSignal,
  db?: DatabaseSync,
) {
  const reply = await dispatch(
    config,
    row,
    { method: 'GET', path: '/internal/binding', headers: {}, body: Buffer.alloc(0) },
    'control',
    signal,
  );
  const digest = applicationDigest(config.update, row.environment);
  const result = z.strictObject({
    update: digest ? z.literal(digest) : z.never().optional(),
    owner: z.literal(row.owner),
    environment: z.literal(row.environment),
    private: z.literal(true),
    ready: z.literal(true),
    schema: z.literal(ownerSchema),
    protections: protectionRevision,
    connections: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  });
  const checked = result.safeParse(await smallResult(reply));
  if (!checked.success) throw unavailable();
  if (!db) return;
  await syncRemovalReceipts(config, row, db, signal, checked.data.protections);
  const saved = db.prepare('SELECT receipt FROM processor_inventory WHERE job=?').get(row.job);
  const known = saved && scopeReceipt.safeParse(JSON.parse(String(saved.receipt)));
  if (known && !known.success) throw unavailable();
  const receipt = known?.data;
  if (receipt) {
    const a = receipt.assignment;
    if (
      a.owner !== row.owner ||
      a.job !== row.job ||
      a.sprite !== row.sprite ||
      a.environment !== row.environment ||
      receipt.until > row.end ||
      receipt.observed > Date.now() + 5000
    )
      throw unavailable();
    a.roles = a.roles.filter(
      (r) => r.role !== 'workos' || r.organization === config.auditOrganization,
    );
  }
  const active = receipt && receipt.until > Date.now() + 1000 ? receipt : null;
  const fingerprint = active ? stamp(active) : undefined;
  if (checked.data.connections === fingerprint) return;
  const response = await dispatch(
    config,
    row,
    {
      method: 'POST',
      path: '/internal/connections',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ receipt: active })),
    },
    'control',
    signal,
  );
  if (
    !z
      .strictObject({ connections: z.literal(fingerprint ?? null) })
      .safeParse(await smallResult(response)).success
  )
    throw unavailable();
}
export async function revokeDestination(config: RoutingSettings, row: Allocation, session: string) {
  const reply = await dispatch(
    config,
    row,
    {
      method: 'POST',
      path: '/internal/revoke',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ session: z.uuid().parse(session) })),
    },
    'control',
    AbortSignal.timeout(10000),
  );
  if (!z.strictObject({ revoked: z.literal(true) }).safeParse(await smallResult(reply)).success)
    throw unavailable();
}
async function relay(
  url: URL,
  res: ServerResponse,
  reply: Response,
  grant: Access,
  signal: AbortSignal,
) {
  const stream = reply.ok && url.pathname === '/api/events';
  const original = reply.ok && url.pathname === '/api/vault/original';
  const file = reply.ok && url.pathname.endsWith('/download');
  const type = reply.headers.get('content-type')?.split(';')[0];
  const disposition = reply.headers.get('content-disposition');
  if (
    !reply.body ||
    (stream
      ? type !== 'text/event-stream'
      : original
        ? type !== 'application/octet-stream' ||
          !/^attachment; filename="herspace-report\.(?:pdf|txt|md)"$/.test(disposition ?? '')
        : file
          ? !['application/json', 'text/plain'].includes(type ?? '') ||
            !/^attachment; filename="herspace-history\.(?:txt|json)"$/.test(disposition ?? '')
          : type !== 'application/json')
  ) {
    await reply.body?.cancel().catch(() => undefined);
    throw unavailable();
  }
  grant.check();
  signal.throwIfAborted();
  const begin = () => {
    res.statusCode = reply.status;
    res.setHeader('Content-Type', original ? 'application/octet-stream' : type + '; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    if ((original || file) && disposition) res.setHeader('Content-Disposition', disposition);
    const length = reply.headers.get('content-length');
    if (!stream && length && /^[0-9]{1,12}$/.test(length)) res.setHeader('Content-Length', length);
  };
  const reader = reply.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      grant.check();
      signal.throwIfAborted();
      if (!res.headersSent) begin();
      if (done) break;
      if (!res.write(value)) await once(res, 'drain', { signal });
    }
    res.end();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
export class PersonalRoutes {
  private inflight = new Map<string, Set<AbortController>>();
  constructor(private accounts: DeviceAccess) {}
  disconnect(session: string) {
    for (const current of this.inflight.get(session) ?? []) current.abort();
  }
  close() {
    for (const session of this.inflight.keys()) this.disconnect(session);
  }
  async forward(req: IncomingMessage, res: ServerResponse, client: Client, url: URL) {
    const method = req.method!,
      path = req.url!;
    if (!personalRoute(method, url.pathname)) throw new HTTPError(404, 'Request unavailable.');
    if ([...url.searchParams.keys()].some((k) => secretParameters.test(k)))
      throw new HTTPError(400, 'Unsupported request parameters.');
    const config = this.accounts.routes;
    if (!config) throw unavailable();
    const headers = downstreamHeaders(req);
    const grant = await this.accounts.authorize(req, client);
    if (res.destroyed) return;
    const { session } = grant.principal;
    const requests = this.inflight.get(session) ?? new Set<AbortController>();
    if (requests.size >= 12) throw new HTTPError(429, 'Finish another request and try again.');
    const guard = new AbortController();
    requests.add(guard);
    this.inflight.set(session, requests);
    const end = () => {
      guard.abort();
      if (!req.complete && !req.destroyed) req.destroy();
      if (res.headersSent && !res.writableEnded) res.destroy();
    };
    const signal = AbortSignal.any([
      guard.signal,
      AbortSignal.timeout(url.pathname === '/api/events' ? 305000 : 120000),
    ]);
    signal.addEventListener('abort', end, { once: true });
    res.once('close', end);
    const timer = setInterval(() => {
      try {
        grant.check();
      } catch {
        end();
      }
    }, 500).unref();
    let verifying = false;
    const renewal = setInterval(() => {
      if (verifying) return;
      verifying = true;
      void grant
        .verify()
        .catch(end)
        .finally(() => {
          verifying = false;
        });
    }, 15000).unref();
    let bytes: Buffer | undefined;
    try {
      bytes = await readBody(req, payloadLimit(method, path));
      signal.throwIfAborted();
      grant.check();
      await verifyDestination(
        config,
        grant.allocation,
        AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        this.accounts.ledger.db,
      );
      grant.check();
      const principal = { ...grant.principal };
      if (url.pathname === '/api/inbox' || url.pathname.startsWith('/api/inbox/'))
        principal.activity = latestActivity(this.accounts.ledger.db, grant.device.environment);
      const exporting = method === 'POST' && url.pathname === '/api/exports';
      const memory = method === 'POST' && url.pathname === '/api/removals';
      const entry = method === 'DELETE' && url.pathname.startsWith('/api/history/');
      if (exporting || memory || entry) {
        if (!req.headers['x-herspace-verification'])
          throw new HTTPError(403, 'Confirm this operation first.');
        const operation = z.uuid().parse(headers['idempotency-key']);
        let data: unknown;
        try {
          data = JSON.parse(bytes.toString('utf8'));
        } catch {
          throw new HTTPError(400, 'Check your request.');
        }
        const purpose = exporting ? 'export' : 'remove';
        const selected = exporting
          ? {
              type: 'export' as const,
              format: z
                .strictObject({
                  operationId: z.literal(operation),
                  format: z.enum(['text', 'json']),
                })
                .parse(data).format,
            }
          : memory
            ? { type: 'memory' as const }
            : {
                type: 'entry' as const,
                id: z.uuid().parse(url.pathname.split('/').at(-1)),
                revision: Number(
                  z
                    .string()
                    .regex(/^"[1-9][0-9]*"$/)
                    .parse(headers['if-match'])
                    .slice(1, -1),
                ),
                cleanup: z
                  .strictObject({ confirm: z.literal(true), cleanup: z.boolean() })
                  .parse(data).cleanup,
              };
        await this.accounts.reverify(req, grant, purpose, operation, selected);
        principal.elevation = { purpose, operation };
      }
      grant.check();
      if (method !== 'GET') invalidateDelivery(this.accounts.ledger.db, grant.device.environment);
      const reply = await dispatch(
        config,
        grant.allocation,
        { method, path, body: bytes, headers },
        principal,
        signal,
      );
      if (
        reply.ok &&
        (memory || entry || (method === 'PUT' && url.pathname.startsWith('/api/consents/')))
      ) {
        try {
          await syncRemovalReceipts(config, grant.allocation, this.accounts.ledger.db, signal);
        } catch (error) {
          await reply.body?.cancel().catch(() => undefined);
          throw error;
        }
      }
      await relay(url, res, reply, grant, signal);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      grant.check();
      if (error instanceof HTTPError || error instanceof z.ZodError) throw error;
      throw unavailable();
    } finally {
      if (method !== 'GET') invalidateDelivery(this.accounts.ledger.db, grant.device.environment);
      clearInterval(timer);
      clearInterval(renewal);
      bytes?.fill(0);
      requests.delete(guard);
      if (requests.size === 0) this.inflight.delete(session);
      signal.removeEventListener('abort', end);
      res.off('close', end);
      guard.abort();
    }
  }
}
