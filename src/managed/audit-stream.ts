import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { auditAction, stamp } from '../connectors/assignment.js';
import { auditObservation } from '../connectors/audit.js';
import type { Settings } from './settings.js';
import type { AllocationLedger } from '../provisioning/ledger.js';
import { dispatch, smallResult } from './routing.js';
import { HTTPError, readBody } from '../server/http.js';

const batch = z
  .array(
    z.object({
      source: z.string(),
      timestamp: z.iso.datetime({ offset: true }),
      organization_id: z.string().optional(),
      event: z.object({ action: z.string() }).passthrough(),
    }),
  )
  .max(256);
const event = auditObservation.omit({ providerDigest: true, organization: true }).extend({
  id: z.string().regex(/^[\w-]{8,128}$/),
  organization_id: z.string().optional(),
  version: z.literal(1).optional(),
  metadata: z.strictObject({}).optional(),
});
const forbidden = () => new HTTPError(403, 'Unknown event destination.');
const digest = (text: string) => createHash('sha256').update(text).digest();
export async function receiveAudit(req: IncomingMessage, c: Settings, ledger: AllocationLedger) {
  const secret = c.WORKOS_AUDIT_STREAM_SECRET;
  const source = c.WORKOS_AUDIT_STREAM_SOURCE;
  const routes = c.routes;
  if (
    !secret ||
    !source ||
    !routes ||
    c.WORKOS_ORG_ID !== routes.auditOrganization ||
    req.headers.origin ||
    req.headers.cookie ||
    req.headers['x-herspace-request'] ||
    req.headers['content-encoding'] ||
    !req.headers.authorization ||
    !timingSafeEqual(digest(req.headers.authorization), digest('Bearer ' + secret))
  )
    throw forbidden();
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? ''))
    throw new HTTPError(415, 'JSON required.');
  const raw = await readBody(req, 524288);
  let deliveries: z.infer<typeof batch>;
  try {
    deliveries = batch.parse(JSON.parse(raw.toString('utf8')));
  } catch {
    throw new HTTPError(400, 'Invalid event stream.');
  }
  const org = c.WORKOS_ORG_ID;
  if (
    deliveries.some(
      (d) =>
        d.source !== source ||
        (d.organization_id && d.organization_id !== org) ||
        (d.event.organization_id !== undefined && d.event.organization_id !== org),
    )
  )
    throw forbidden();
  const owners = new Map(
    ledger
      .inventory()
      .filter((r) => r.status === 'ready' && r.end > Date.now())
      .map((r) => [stamp(['audit', r.owner, org]), r]),
  );
  let matched = 0,
    ignored = 0;
  for (const entry of deliveries) {
    if (!auditAction.safeParse(entry.event.action).success) {
      ignored++;
      continue;
    }
    const checked = event.safeParse(entry.event);
    if (!checked.success) {
      ignored++;
      continue;
    }
    const e = checked.data;
    const row = owners.get(e.actor.id);
    if (!row) {
      ignored++;
      continue;
    }
    const observation = auditObservation.parse({
      action: e.action,
      actor: e.actor,
      context: e.context,
      targets: e.targets,
      occurred_at: e.occurred_at,
      providerDigest: stamp([org, e.id]),
      organization: org,
    });
    const reply = await dispatch(
      routes,
      row,
      {
        method: 'POST',
        path: '/internal/audit-receipt',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(observation)),
      },
      'control',
      AbortSignal.timeout(8000),
    );
    const result = z.strictObject({ matched: z.boolean() }).parse(await smallResult(reply));
    if (result.matched) matched++;
    else ignored++;
  }
  return { matched, ignored };
}
