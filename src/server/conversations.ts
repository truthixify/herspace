import { z } from 'zod';
import { companionTurn, alertUrgent } from '../agent/orchestrator.js';
import type { JobContext } from '../agent/jobs.js';
import { localTime } from '../domain/dates.js';
import { evaluateClinicalSafety, higherSafety, safetyVersion } from '../domain/safety-rules.js';
import { transaction } from '../storage/db.js';
import { trackingFor } from '../storage/episodes.js';
import { findSource, retireRevision } from '../storage/history.js';
import { requireReading, openNotice } from '../storage/notices.js';
import { reviewOf } from '../storage/turns.js';
import { HTTPError } from './http.js';
import { checkRevision } from './pregnancies.js';

type Scope = JobContext & Parameters<typeof companionTurn>[0];
const approval = z.strictObject({ confirm: z.literal(true) });
const correction = approval.extend({
  transcript: z.string().trim().min(1).max(4000),
  minimumLevel: z.enum(['normal', 'caution', 'urgent']).optional(),
});
const unsupported = approval.extend({ decision: z.literal('unsupported') });

function validated<T>(schema: z.ZodType<T>, body: unknown) {
  const result = schema.safeParse(body);
  if (!result.success) throw new HTTPError(422, 'Review the message and confirm this action.');
  return result.data;
}

function read(scope: Scope, id: string, expected: string | undefined) {
  const { db, store, profile, now } = scope;
  const source = findSource(db, profile.id, id);
  const message = store.conversations.get(id);
  if (
    !source ||
    source.kind !== 'conversation' ||
    !message ||
    message.profile_id !== profile.id ||
    id.startsWith('checkin-')
  )
    throw new HTTPError(404, 'Message unavailable.');
  checkRevision(source.revision, expected);
  const current = trackingFor(store, profile, localTime(now, profile.timezone).date);
  return { source, message, current };
}

export function reviseMessage(
  scope: Scope,
  id: string,
  expected: string | undefined,
  body: unknown,
  flag: boolean,
) {
  const { db, profile, store, now, events } = scope;
  const input = flag ? undefined : validated(correction, body);
  let assessed =
    input &&
    evaluateClinicalSafety({
      mode: profile.mode,
      text: input.transcript,
      minimumLevel: input.minimumLevel,
    });
  const save = () =>
    transaction(db, () => {
      const { source, message, current } = read(scope, id, expected);
      if (flag) {
        validated(unsupported, body);
        const stage = reviewOf(db, profile.id, id)?.stage;
        if (message.safety_level !== 'normal' || (stage !== 'answered' && stage !== 'original'))
          throw new HTTPError(409, 'A safety message or retired answer cannot be hidden.');
      } else if (message.input_mode !== 'voice')
        throw new HTTPError(422, 'Only a voice transcript can be corrected.');
      if (input?.transcript === message.transcript)
        throw new HTTPError(422, 'Make a change before saving this transcript.');
      const transcript = input?.transcript ?? message.transcript;
      const assessment = {
        mode: profile.mode,
        currentOrRecentPregnancy: current.currentOrRecentPregnancy || !!source.episode_id,
      };
      const revised = evaluateClinicalSafety({
        ...assessment,
        text: transcript,
        minimumLevel: input?.minimumLevel,
      });
      if (input) assessed = revised;
      const safety =
        message.safety_level === 'urgent'
          ? higherSafety(
              evaluateClinicalSafety({
                ...assessment,
                text: message.transcript,
                minimumLevel: 'urgent',
              }),
              revised,
            )
          : revised;
      const clear = {
        audio_available: 0 as const,
        cited_memory_ids_json: [],
        cited_record_ids_json: [],
        suggested_activities_json: [],
      };
      const cleanup = retireRevision(db, source, now, {
        ...message,
        ...clear,
        reply_text:
          message.safety_level === 'urgent' ? message.reply_text : 'The earlier reply was retired.',
      });
      db.prepare('DELETE FROM conversation_choices WHERE conversation_id=? AND profile_id=?').run(
        id,
        profile.id,
      );
      db.prepare('DELETE FROM conversation_evidence WHERE conversation_id=? AND profile_id=?').run(
        id,
        profile.id,
      );
      const previousWarning = message.safety_level === 'urgent' && revised.level !== 'urgent';
      const replacement = flag
        ? 'You marked this reply unsupported. Check the original observations in History.'
        : 'Transcript corrected. Ask again when you’re ready.';
      const reply = previousWarning
        ? message.reply_text
        : safety.level === 'urgent'
          ? safety.bannerBody!
          : [replacement, ...safety.actionAdvice].join(' ');
      store.conversations.update(id, {
        ...clear,
        transcript,
        reply_text: reply,
        safety_level: safety.level,
      });
      if (revised.level === 'urgent') requireReading(db, profile.id, safety, now);
      const stage = safety.level === 'urgent' ? 'warning' : flag ? 'unsupported' : 'corrected';
      db.prepare(
        `INSERT INTO turn_reviews(conversation_id,profile_id,revision,stage,assessed_at,rules_version)
      VALUES(?,?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET revision=excluded.revision,
      stage=excluded.stage,assessed_at=excluded.assessed_at,rules_version=excluded.rules_version,
      speech_digest=NULL,report_revision=NULL`,
      ).run(id, profile.id, source.revision + 1, stage, now.toISOString(), safetyVersion);
      if (!globalThis.__HERSPACE_DEV__)
        db.prepare(
          "UPDATE exports SET status='expired' WHERE status IN ('ready','transferring')",
        ).run();
      return {
        id,
        review: reviewOf(db, profile.id, id),
        safety,
        cleanup,
        replyText: reply,
        transcript,
        previousWarning,
      };
    });
  let result;
  try {
    result = save();
  } catch (error) {
    if (assessed?.level !== 'urgent') throw error;
    alertUrgent(scope, profile.id, assessed);
    throw new HTTPError(
      error instanceof HTTPError ? error.status : 503,
      'The correction was assessed but could not be saved.',
      assessed.guidance ?? 'general',
    );
  }
  if (result.safety.level === 'urgent' && !result.previousWarning)
    alertUrgent(scope, profile.id, result.safety);
  events.emit({ type: 'history_changed', profileId: profile.id });
  return result;
}

export async function submitCorrection(
  scope: Scope,
  id: string,
  expected: string | undefined,
  body: unknown,
) {
  const input = validated(approval.extend({ spoken: z.boolean().optional() }), body);
  const { db, profile, events, now } = scope;
  const { source, message } = transaction(db, () => {
    const target = read(scope, id, expected);
    if (openNotice(db, profile.id) || target.message.safety_level === 'urgent')
      throw new HTTPError(409, 'Keep urgent guidance visible and start a new message when ready.');
    // An explicit correction can be reassessed after a check-in syncs, never across episodes.
    const { current, source } = target;
    if (
      target.message.input_mode !== 'voice' ||
      source.episode_id !== current.episodeId ||
      (source.episode_id
        ? source.episode_revision !== current.episode?.revision
        : source.occurred_at < (current.episode?.closed_at ?? ''))
    )
      throw new HTTPError(409, 'Start a new question on your current timeline.');
    const claim = db
      .prepare(
        `UPDATE turn_reviews SET stage='sending' WHERE conversation_id=? AND profile_id=? AND revision=? AND stage IN ('corrected','interrupted')`,
      )
      .run(id, profile.id, target.source.revision);
    if (!claim.changes)
      throw new HTTPError(409, 'Check the saved reply before sending another question.');
    return target;
  });
  events.emit({ type: 'history_changed', profileId: profile.id });
  try {
    return await companionTurn(
      scope,
      profile,
      { text: message.transcript, minimumLevel: message.safety_level, spoken: input.spoken },
      now,
      { id, revision: source.revision },
    );
  } finally {
    const pending = db
      .prepare(
        "UPDATE turn_reviews SET stage='interrupted' WHERE conversation_id=? AND profile_id=? AND revision=? AND stage='sending'",
      )
      .run(id, profile.id, source.revision);
    if (pending.changes) events.emit({ type: 'history_changed', profileId: profile.id });
  }
}
