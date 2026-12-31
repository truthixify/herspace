import { createHash, randomUUID } from 'node:crypto';
import { webRevision } from '../src/server/web-revision.ts';
import { safetyVersion } from '../src/domain/safety-rules.ts';
import { ownerSchema } from '../src/storage/version.ts';
import {
  clinicalFamilies,
  processors,
  operationalReviews,
  destinations,
} from '../src/qualification/intake.ts';

export const fingerprint = (data) => createHash('sha256').update(data).digest('hex');
const reference = fingerprint(randomUUID());
export const isolatedIntake = () => ({ reference, locale: 'en-GB' });

export function reviewRecord(env) {
  const now = Date.now();
  const verdict = () => ({
    reviewer: 'Automated test only',
    qualification: 'Isolated fixture',
    version: safetyVersion,
    evidenceSha256: fingerprint(randomUUID()),
    decision: 'approved',
    decidedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 86400000).toISOString(),
  });
  const decisions = (keys, make = verdict) => Object.fromEntries(keys.map((key) => [key, make()]));
  return {
    format: 1,
    locale: 'en-GB',
    safetyVersion,
    schema: ownerSchema,
    webSha256: webRevision('www/dist'),
    ownerImage: env.HERSPACE_OWNER_IMAGE,
    organization: env.HERSPACE_SPRITES_ORG,
    origin: env.HERSPACE_ACCESS_ORIGIN,
    revision: env.HERSPACE_PILOT_REVISION,
    from: env.HERSPACE_PILOT_START,
    until: env.HERSPACE_PILOT_END,
    support: env.HERSPACE_PILOT_SUPPORT,
    contact: 'Isolated test only',
    clinical: decisions(clinicalFamilies),
    referrals: decisions(destinations, () => ({
      ...verdict(),
      destination: 'Test only',
      checkedAt: new Date(now - 2000).toISOString(),
      source: 'https://service.invalid',
    })),
    processors: decisions(processors),
    operations: decisions(operationalReviews),
    issues: [],
  };
}
