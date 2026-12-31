import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { stamp } from '../connectors/assignment.js';
import type { Inspection } from '../personal/inspection.js';
import type { Allocation } from '../provisioning/ledger.js';

type Window = NonNullable<Inspection['window']>;
const enrollment = z.object({
  id: z.uuid(),
  client: z.enum(['web', 'android', 'ios']),
  session: z.uuid(),
  providerUser: z.string().regex(/^user_[A-Za-z0-9]+$/),
  providerSession: z.string().regex(/^session_[A-Za-z0-9]+$/),
  authenticated: z.int().positive(),
  issued: z.int().positive(),
  revoked: z.int().positive().nullable(),
  removed: z.int(),
  awaiting: z.int(),
});
export function correlate(db: DatabaseSync, assignment: Allocation, run: string, window: Window) {
  if (
    !assignment.sprite ||
    !window.sameBuild ||
    window.receipt !== stamp([run, assignment.environment])
  )
    throw new Error('A matching private service is required.');
  const { entry, turns, documents, entryBriefs, invalidations, ...start } = window.journey;
  const devices = db
    .prepare(
      `SELECT d.id,d.client,d.session,d.providerUser,d.providerSession,d.authenticated,d.issued,d.revoked,
 d.digest IS NULL AS removed,EXISTS(SELECT 1 FROM session_revocations s WHERE s.device=d.id) AS awaiting
 FROM managed_devices d WHERE d.environment=?`,
    )
    .all(assignment.environment)
    .map((value) => enrollment.parse(value));
  if (
    new Set(devices.map((d) => d.providerUser)).size > 1 ||
    new Set(devices.map((d) => d.providerSession)).size !== devices.length ||
    devices.some((d) => d.authenticated * 1000 > d.issued + 60000 || d.issued > Date.now() + 60000)
  )
    throw new Error('Device assignment mismatch.');
  const lookup = (token: string | null | undefined) =>
    devices.find((d) => token === stamp([window.receipt, 'client', d.id]));
  const writer = lookup(entry?.writer),
    reader = lookup(entry?.reader);
  const joined = turns.map(({ device, ...turn }) => ({
    ...turn,
    client: lookup(device)?.client ?? null,
  }));
  const writerRevoked = !!(
    writer?.revoked &&
    writer.removed &&
    !writer.awaiting &&
    writer.revoked >= Date.parse(window.started) &&
    invalidations.includes(stamp([window.receipt, 'revocation', writer.session]))
  );
  const since = Date.parse(window.started);
  const byAnotherClient = !!(
    reader &&
    writer &&
    reader.id !== writer.id &&
    reader.providerSession !== writer.providerSession
  );
  const nativeToWeb = byAnotherClient && writer?.client !== 'web' && reader?.client === 'web';
  const readerPairedDuringRun = !!(byAnotherClient && reader && reader.issued >= since);
  const single = (item: (typeof joined)[number]) =>
    item.intact &&
    item.screened &&
    item.requests === 1 &&
    !!(item.model && item.destination && item.exchange);
  const linked = joined.filter(
    (t) =>
      t.client &&
      single(t) &&
      t.result === 'response' &&
      t.decision &&
      t.changed &&
      t.input &&
      t.output &&
      t.index &&
      t.recall &&
      t.timedSource &&
      turns.filter((other) => other.input === t.input).length === 1 &&
      turns.filter((other) => other.output === t.output).length === 1,
  );
  const pairs = documents.filter((d) => d.current && d.reviewed && d.audit && d.pdf !== d.markdown);
  return {
    ...start,
    run: stamp([run]),
    owner: stamp([run, 'owner', assignment.owner]),
    instance: stamp([run, 'instance', assignment.sprite]),
    identity: devices[0] ? stamp([run, 'identity', devices[0].providerUser]) : null,
    entry:
      entry && writer
        ? {
            receipt: entry.receipt,
            from: writer.client,
            to: reader?.client ?? null,
            byAnotherClient,
            nativeToWeb,
            readerPairedDuringRun,
            writerRevoked,
          }
        : null,
    entryBriefs: entryBriefs.map(({ writer, keeper, delivery, ...brief }) => ({
      ...brief,
      writtenOn: lookup(writer)?.client ?? null,
      keptOn: lookup(keeper)?.client ?? null,
      delivery: delivery
        ? {
            client: lookup(delivery.device)?.client ?? null,
            pdf: delivery.pdf,
            markdown: delivery.markdown,
          }
        : null,
    })),
    turns: joined,
    documents,
    joinedTurns: linked.map((t) => t.receipt),
    joinedPairs: pairs.map((p) => p.receipt),
    unmatchedCalls: joined.filter(
      (t) => !t.intact || t.requests > 1 || (t.requests === 1 && !single(t)),
    ).length,
  };
}

export type Correlation = ReturnType<typeof correlate>;

export function compareAccounts(primary: Correlation, declined: Correlation) {
  const distinct = !!(
    primary.run === declined.run &&
    primary.identity &&
    declined.identity &&
    primary.owner !== declined.owner &&
    primary.instance !== declined.instance &&
    primary.identity !== declined.identity
  );
  const startingEntry = !!(
    primary.initiallyEmpty &&
    primary.entry?.nativeToWeb &&
    primary.entry.readerPairedDuringRun
  );
  const combined = !!(
    startingEntry &&
    primary.joinedTurns.length &&
    primary.joinedPairs.length &&
    !primary.unmatchedCalls
  );
  const privateEntry = !!(
    distinct &&
    declined.initiallyEmpty &&
    declined.noOptionalExchanges &&
    declined.entry?.byAnotherClient &&
    !declined.unmatchedCalls &&
    !declined.documents.length &&
    declined.turns.every((t) => !t.requests && !t.input && !t.output && !t.index && !t.recall)
  );
  return { distinct, startingEntry, combined, privateEntry };
}
