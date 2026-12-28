import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { auditAction, auditRegion, stamp } from './assignment.js';
import { requireSuccess, GatewayError, type SpritesConnectorClient } from './gateway.js';

export const auditObservation = z.strictObject({
  action: auditAction,
  occurred_at: z.iso.datetime({ offset: true }),
  actor: z.strictObject({ type: z.literal('user'), id: z.string().regex(/^[a-f0-9]{64}$/) }),
  targets: z.tuple([z.strictObject({ type: z.literal('resource'), id: z.uuid() })]),
  context: z.strictObject({ location: z.string().regex(/^[a-z]{3}$/) }),
  organization: z.string().regex(/^org_[A-Za-z0-9]+$/),
  providerDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

export function matchEvent(db: DatabaseSync, input: unknown) {
  const observation = auditObservation.parse(input);
  const { action, actor, targets, organization, providerDigest, context } = observation;
  const time = new Date(observation.occurred_at).toISOString();
  const reference = targets[0].id;
  const existing = db
    .prepare(
      `SELECT a.provider_digest,a.status FROM audit_events a
 JOIN consent_events c ON c.id=a.grant_id AND c.profile_id='owner' AND c.purpose='audit' AND c.granted=1
 JOIN provider_requests r ON r.id=a.reference AND r.purpose='audit' AND r.grant_id=c.id AND r.destination=c.destination
 WHERE a.action=? AND a.reference=? AND a.occurred_at=? AND a.region=? AND a.actor=? AND a.organization=?
 AND NOT EXISTS(SELECT 1 FROM consent_events n WHERE n.purpose='audit' AND n.id>c.id)`,
    )
    .get(action, reference, time, context.location, actor.id, stamp(organization));
  if (
    !existing ||
    existing.status === 'failed' ||
    (existing.provider_digest && existing.provider_digest !== providerDigest)
  )
    return false;
  if (existing.provider_digest) return true;
  return (
    db
      .prepare(
        `UPDATE audit_events SET status='confirmed',provider_digest=?,confirmed_at=? WHERE reference=? AND provider_digest IS NULL
 AND NOT EXISTS(SELECT 1 FROM audit_events WHERE provider_digest=?)`,
      )
      .run(providerDigest, new Date().toISOString(), reference, providerDigest).changes === 1
  );
}

export async function documentAudit(
  db: DatabaseSync,
  gateway: SpritesConnectorClient,
  action: z.infer<typeof auditAction>,
  source: string,
) {
  const { HERSPACE_WORKOS_ORG_ID: organization, HERSPACE_WORKOS_USER_ID: actor } = gateway.config;
  const grant = gateway.consent?.approvedAuditAction(action);
  const region = auditRegion(process.env);
  if (!grant || !actor || !organization || !region || !auditAction.safeParse(action).success)
    return;
  const reference = randomUUID();
  const occurred_at = new Date().toISOString();
  const inserted = db
    .prepare(
      `INSERT OR IGNORE INTO audit_events(reference,resource,action,grant_id,occurred_at,region,actor,organization,status)
 VALUES(?,?,?,?,?,?,?,?,'sending')`,
    )
    .run(
      reference,
      stamp(['resource', actor, source]),
      action,
      grant,
      occurred_at,
      region,
      actor,
      stamp(organization),
    );
  if (!inserted.changes) return;
  const event = {
    action,
    version: 1,
    occurred_at,
    actor: { type: 'user', id: actor },
    targets: [{ type: 'resource', id: reference }],
    context: { location: region },
  };
  let status: 'unknown' | 'accepted' | 'failed' = 'unknown';
  try {
    const result = requireSuccess(
      'workos',
      await gateway.request({
        provider: 'workos',
        method: 'POST',
        path: '/audit_logs/events',
        timeoutMs: 6000,
        auditId: reference,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organization_id: organization, event }),
      }),
    );
    const reply = z.object({ success: z.boolean() }).safeParse(await result.json());
    if (reply.success) status = reply.data.success ? 'accepted' : 'failed';
  } catch (error) {
    if (
      error instanceof GatewayError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408
    )
      status = 'failed';
  } finally {
    db.prepare("UPDATE audit_events SET status=? WHERE reference=? AND status='sending'").run(
      status,
      reference,
    );
    if (gateway.consent?.grant('audit') === grant)
      gateway.consent.report('workos', status === 'accepted');
  }
}
