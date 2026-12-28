import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const openingNames = ['pain', 'tired', 'worried', 'listen', 'plan', 'nausea'] as const;
export const focusNames = ['care', 'calendar', 'records', 'listen', 'history'] as const;
export const choiceSchema = z.strictObject({
  opening: z.enum(openingNames),
  focus: z.enum(focusNames),
  activityId: z.string().min(1).max(80).nullable(),
});
export type Choice = z.infer<typeof choiceSchema>;
const outcome = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('assisted'),
    provider: z.enum(['openai', 'anthropic', 'google-gemini', 'openrouter']),
    model: z.string().min(1).max(200),
    downstream: z.string().max(150).nullable(),
    selection: choiceSchema,
  }),
  z.strictObject({ kind: z.enum(['off', 'unavailable', 'invalid', 'blocked', 'preview']) }),
]);
export type Assistance = z.infer<typeof outcome>;

export function saveAssistance(
  db: DatabaseSync,
  profile: string,
  id: string,
  result: Assistance,
  proof?: string,
) {
  if ((result.kind === 'assisted') !== !!proof) throw new Error('Missing choice evidence.');
  db.prepare('INSERT INTO conversation_choices VALUES(?,?,?,?)').run(
    id,
    profile,
    JSON.stringify(outcome.parse(result)),
    proof ?? null,
  );
}
export function assistanceFor(db: DatabaseSync, profile: string, id: string) {
  const row = db
    .prepare('SELECT outcome FROM conversation_choices WHERE profile_id=? AND conversation_id=?')
    .get(profile, id);
  return row ? outcome.parse(JSON.parse(String(row.outcome))) : null;
}
