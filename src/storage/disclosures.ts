import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Purpose } from '../domain/consent.js';

const terms = z.object({
  title: z.string(),
  recipient: z.string(),
  detail: z.string().optional(),
  fields: z.string(),
  retention: z.string(),
  removal: z.string(),
  decline: z.string(),
});

export function savedTerms(disclosure: z.infer<typeof terms>) {
  return JSON.stringify(terms.parse(disclosure));
}

export function changedTerms(previous: unknown, current: z.infer<typeof terms>) {
  if (typeof previous !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(previous);
  } catch {
    return undefined;
  }
  const before = terms.strict().safeParse(parsed).data;
  if (!before) return undefined;
  return terms.keyof().options.filter((key) => before[key] !== current[key]);
}

const issued = z.object({
  id: z.int().positive(),
  version: z.int().positive(),
  effective_at: z.iso.datetime(),
  terms_json: z.string().nullable(),
  recipient: z.string().nullable(),
  requests: z.int().nonnegative(),
  last_request: z.iso.datetime().nullable(),
  withdrawn: z.iso.datetime().nullable(),
});

export function disclosureHistory(db: DatabaseSync, purpose: Purpose, before?: number) {
  const pageSize = 10;
  const approvals = db
    .prepare(
      `
    WITH grants AS (
      SELECT id,profile_id,purpose,version,effective_at,terms_json
      FROM consent_events WHERE profile_id='owner' AND purpose=? AND granted=1 AND id<?
      ORDER BY id DESC LIMIT ?
    )
    SELECT g.id,g.version,g.effective_at,g.terms_json,
      (SELECT CASE WHEN next.granted=0 THEN next.effective_at END FROM consent_events next
        WHERE next.profile_id=g.profile_id AND next.purpose=g.purpose AND next.id>g.id
        ORDER BY next.id LIMIT 1) AS withdrawn,
      COUNT(r.grant_id) AS requests,MAX(r.started) AS last_request,MAX(r.recipient) AS recipient
    FROM grants g LEFT JOIN provider_requests r
      ON r.profile_id=g.profile_id AND r.purpose=g.purpose AND r.grant_id=g.id
    GROUP BY g.id ORDER BY g.id DESC
  `,
    )
    .all(purpose, before ?? Number.MAX_SAFE_INTEGER, pageSize + 1)
    .map((row) => issued.parse(row));
  return {
    purpose,
    grants: approvals.slice(0, pageSize).map((row) => {
      const original = row.terms_json ? terms.parse(JSON.parse(row.terms_json)) : null;
      return {
        version: row.version,
        grantedAt: row.effective_at,
        withdrawnAt: row.withdrawn,
        recipient: original?.recipient ?? row.recipient,
        terms: original,
        requests: row.requests,
        lastRequest: row.last_request,
      };
    }),
    before: approvals.length > pageSize ? approvals[pageSize - 1]!.id : null,
  };
}
