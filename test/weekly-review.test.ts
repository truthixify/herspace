import { it, expect } from 'vitest';
import { approvedRegions, weeklyDigest, type WeeklyDecision } from '../src/domain/weekly-review.js';
import register from '../src/domain/weekly-decisions.json' with { type: 'json' };
it('checks the exact weekly copy, safety version, region, approval window and subsequent withdrawals', () => {
  const testOnly: WeeklyDecision = {
    locale: 'en-US',
    version: register.version,
    sha256: weeklyDigest,
    decision: 'approved',
    effective: '2026-12-01',
    expires: '2027-01-01',
    reference: 'unit',
    source: 'https://example.invalid',
    reviewer: 'automated test',
    qualification: 'test',
    cases: ['all weeks'],
  };
  const day = '2026-12-28';
  expect(approvedRegions(day, [testOnly])).toEqual(['en-US']);
  expect(approvedRegions(day, [{ ...testOnly, decision: 'declined' }])).toEqual([]);
  expect(approvedRegions(day, [{ ...testOnly, sha256: '0'.repeat(64) }])).toEqual([]);
  expect(approvedRegions(day, [{ ...testOnly, version: 'other' }])).toEqual([]);
  expect(approvedRegions('2026-11-30', [testOnly])).toEqual([]);
  expect(approvedRegions('2027-01-01', [testOnly])).toEqual([]);
  expect(
    approvedRegions(day, [{ ...testOnly, decision: 'withdrawn', effective: day }, testOnly]),
  ).toEqual([]);
});
