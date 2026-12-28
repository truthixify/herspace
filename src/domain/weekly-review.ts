import { createHash } from 'node:crypto';
import { z } from 'zod';
import register from './weekly-decisions.json' with { type: 'json' };
import { weeklyMaterial } from './pregnancy.js';
import { safetyVersion } from './safety-rules.js';

export const weeklyDigest = createHash('sha256')
  .update(JSON.stringify({ safetyVersion, weeklyMaterial }))
  .digest('hex');
const review = z.strictObject({
  locale: z.string().regex(/^en-[A-Z]{2}$/),
  version: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  reviewer: z.string().trim().min(1),
  qualification: z.string().trim().min(1),
  reference: z.string().trim().min(1),
  source: z.url({ protocol: /^https$/ }),
  decision: z.enum(['approved', 'declined', 'withdrawn']),
  effective: z.iso.date(),
  expires: z.iso.date(),
  cases: z.array(z.string().trim().min(1)).min(1),
});
export type WeeklyDecision = z.infer<typeof review>;
const decisions = z.array(review).parse(register.decisions);
export function approvedRegions(date: string, records: readonly WeeklyDecision[] = decisions) {
  const current = new Map<string, WeeklyDecision>();
  for (const item of records) {
    const prior = current.get(item.locale);
    if (item.effective <= date && (!prior || prior.effective <= item.effective))
      current.set(item.locale, item);
  }
  return [...current.values()]
    .filter(
      (row) =>
        row.decision === 'approved' &&
        row.version === register.version &&
        row.sha256 === weeklyDigest &&
        date < row.expires,
    )
    .map((row) => row.locale);
}
