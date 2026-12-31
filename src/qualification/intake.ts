import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { safetyVersion } from '../domain/safety-rules.js';
import { ownerSchema } from '../storage/version.js';
import { organization, pinnedImage } from '../provisioning/destination.js';
import { readPrivateFile } from '../provisioning/private-file.js';
import { webRevision } from '../server/web-revision.js';
import type { Offer } from '../provisioning/ledger.js';

export const clinicalFamilies = [
  'urgent',
  'maternal',
  'bleedingAndMovement',
  'crisis',
  'uncertainInput',
  'followUp',
  'careEligibility',
  'weeklyContent',
  'languageAndWording',
] as const;
export const processors = [
  'fly',
  'authkit',
  'auditLogs',
  'deepgram',
  'pinecone',
  'box',
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'apns',
  'fcm',
  'webPush',
] as const;
export const operationalReviews = [
  'permissions',
  'retention',
  'privacy',
  'support',
  'incidentResponse',
  'security',
  'accessibility',
  'devices',
  'recovery',
  'restore',
  'rollback',
  'serviceJourney',
  'deletion',
] as const;
export const destinations = ['emergency', 'maternity', 'crisis'] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime({ offset: true });
const label = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
const verdict = z.strictObject({
  reviewer: label,
  qualification: label,
  version: label,
  evidenceSha256: digest,
  decision: z.enum(['approved', 'declined', 'withdrawn', 'unsupported']),
  decidedAt: instant,
  expiresAt: instant,
});
const verifiedRoute = verdict.extend({
  destination: label,
  checkedAt: instant,
  source: z.url({ protocol: /^https$/ }),
});
const issue = z.strictObject({
  id: z.uuid(),
  risk: z.enum(['low', 'moderate', 'high', 'critical']),
  status: z.enum(['open', 'fixed', 'verified']),
  verification: verdict.optional(),
});
const regionNames = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
const locale = z
  .string()
  .regex(/^en-[A-Z]{2}$/)
  .refine((v) => !!regionNames.of(v.slice(3)));
const packet = z.strictObject({
  format: z.literal(1),
  locale,
  safetyVersion: z.literal(safetyVersion),
  schema: z.literal(ownerSchema),
  webSha256: digest,
  ownerImage: pinnedImage,
  organization,
  origin: z.url({ protocol: /^https$/ }),
  revision: label,
  from: instant,
  until: instant,
  support: z.email(),
  contact: label,
  clinical: z.record(z.enum(clinicalFamilies), verdict),
  referrals: z.record(z.enum(destinations), verifiedRoute),
  processors: z.record(z.enum(processors), verdict),
  operations: z.record(z.enum(operationalReviews), verdict),
  issues: z.array(issue).max(1000),
});
export type IntakeReview = z.infer<typeof packet>;
export interface Clearance {
  reference: string;
  locale: string;
}
export type IntakeCheck = (now: number, offer?: Offer) => Clearance | undefined;

function accepted(item: z.infer<typeof verdict>, now: number) {
  return (
    item.decision === 'approved' &&
    Date.parse(item.decidedAt) <= now &&
    now < Date.parse(item.expiresAt)
  );
}

export function currentReview(record: IntakeReview, now: number) {
  const decisions = [
    ...Object.values(record.clinical),
    ...Object.values(record.processors),
    ...Object.values(record.operations),
    ...Object.values(record.referrals),
  ];
  return (
    decisions.every((d) => accepted(d, now)) &&
    Object.values(record.clinical).every((d) => d.version === safetyVersion) &&
    Object.values(record.referrals).every(
      (d) => Date.parse(d.checkedAt) <= Date.parse(d.decidedAt),
    ) &&
    new Set(record.issues.map((i) => i.id)).size === record.issues.length &&
    record.issues.every((i) =>
      i.status === 'verified'
        ? !!i.verification && accepted(i.verification, now)
        : !i.verification && i.risk !== 'high' && i.risk !== 'critical',
    )
  );
}

export function reviewCheck(env: NodeJS.ProcessEnv, forWorker = false): IntakeCheck | undefined {
  const path = env.HERSPACE_INTAKE_FILE;
  const reference = env.HERSPACE_INTAKE_SHA256;
  const image = env.HERSPACE_OWNER_IMAGE;
  const org = env.HERSPACE_SPRITES_ORG;
  const origin = env.HERSPACE_ACCESS_ORIGIN;
  const language = env.HERSPACE_INTAKE_LOCALE;
  if (!path || !reference || !digest.safeParse(reference).success || !language || !image || !org)
    return;
  let verified: IntakeReview | undefined;
  return (now, offer) => {
    try {
      // Revocation must take effect even between a terms lookup and a reservation.
      const data = readPrivateFile(path);
      if (createHash('sha256').update(data).digest('hex') !== reference) return;
      if (!verified) {
        const record = packet.parse(JSON.parse(data.toString('utf8')));
        if (
          record.ownerImage !== image ||
          record.organization !== org ||
          record.locale !== language ||
          (!forWorker &&
            (record.origin !== origin || record.webSha256 !== webRevision(resolve('www/dist'))))
        )
          return;
        verified = record;
      }
      if (
        !forWorker &&
        (!offer ||
          verified.from !== offer.HERSPACE_PILOT_START ||
          verified.until !== offer.HERSPACE_PILOT_END ||
          verified.revision !== offer.HERSPACE_PILOT_REVISION ||
          verified.support !== offer.HERSPACE_PILOT_SUPPORT)
      )
        return;
      if (!currentReview(verified, now)) return;
      return { reference, locale: verified.locale };
    } catch {
      return;
    }
  };
}
