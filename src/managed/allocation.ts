import type { DeviceSessions } from './devices.js';
import { z } from 'zod';
import type { IncomingMessage } from 'node:http';
import { HTTPError, jsonBody } from '../server/http.js';
import { publicStatus, type AllocationLedger } from '../provisioning/ledger.js';
import type { HostedIdentity } from './authkit.js';
import type { Attempts, Client } from './attempts.js';

const start = z.strictObject({
  reconnect: z.boolean().default(false),
  terms: z.string().min(1).max(40).optional(),
});
export async function accountRoute(
  req: IncomingMessage,
  client: Client,
  attempts: Attempts,
  provider: HostedIdentity,
  ledger: AllocationLedger,
  sessions: DeviceSessions,
) {
  const data =
    req.method === 'POST'
      ? start.parse(await jsonBody(req))
      : { reconnect: req.headers['x-herspace-client'] === 'reconnect', terms: undefined };
  const purpose = data.reconnect ? 'reconnect' : 'start';
  const key = z.uuid().parse(req.headers['idempotency-key']);
  const value = z.string().parse(req.headers['x-herspace-verification']);
  const inspect = () => attempts.proof(client, value, purpose, key, undefined, false);
  const first = inspect();
  const valid = await provider.active(first.identity).catch(() => {
    throw new HTTPError(503, 'Unable to confirm your sign-in. Please try again.');
  });
  if (!valid || inspect().subject !== first.subject)
    throw new HTTPError(403, 'Verify your account again.');
  const localScope = req.headers['x-herspace-scope'];
  if (localScope !== undefined && (!data.reconnect || !z.uuid().safeParse(localScope).success))
    throw new HTTPError(
      409,
      'Reconnect the account that owns the protected entries on this device.',
    );
  const current =
    req.method === 'POST' && !data.reconnect
      ? ledger.reserve(first.subject, data.terms ?? '')
      : ledger.lookup(first.subject);
  if (localScope !== undefined && localScope !== current?.environment)
    throw new HTTPError(
      409,
      'Reconnect the account that owns the protected entries on this device.',
    );
  if (!current)
    throw new HTTPError(
      404,
      'No existing space was found for this account. Check the account or start privately.',
    );
  const result = publicStatus(current);
  if (result.status !== 'ready') return result;
  return { ...result, ...sessions.offer(current, inspect(), client) };
}
