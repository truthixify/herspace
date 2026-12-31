import { invalidatePatterns } from '../storage/patterns.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contextFor } from '../agent/context.js';
import { enqueueMemory, committedMemory } from '../agent/jobs.js';
import { alertUrgent } from '../agent/orchestrator.js';
import { evaluateClinicalSafety } from '../domain/safety-rules.js';
import { deviceScreen } from '../domain/check-in.js';
import { clockView, progress, readTimer } from '../storage/care.js';
import { sourceMatches } from '../storage/episodes.js';
import { openNotice, requireReading } from '../storage/notices.js';
import { pain, schemas } from '../storage/repositories.js';
import type { Scope } from './actions.js';
import { HTTPError } from './http.js';
import { verifyEpisode } from './pregnancies.js';
import { oncePerEvent, type Capture } from './receipts.js';

const revision = z.int().positive();
const id = z.string().min(1).max(128);
const request = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('start'),
    activity_id: id,
    excludeCyclePhase: z.literal(true).optional(),
    pain_before: pain.nullable().default(null),
  }),
  z.strictObject({
    action: z.enum(['pause', 'resume', 'handoff', 'extend', 'stop', 'cancel']),
    id,
    revision,
  }),
  z.strictObject({
    action: z.literal('complete'),
    id,
    revision: revision.optional(),
    pain_after: pain.nullable().default(null),
    helped: schemas.relief_sessions.shape.helped.default(null),
    notes: z.string().max(4000).optional(),
    ...deviceScreen.shape,
  }),
]);
export async function reliefSession(
  scope: Scope,
  body: unknown,
  capture: Capture | undefined,
  device: string,
) {
  const { db, store, profile, now, events } = scope;
  const owner = profile.id;
  const data = request.parse(body);
  const actionId = capture?.clientEventId ?? randomUUID();
  if (!capture && data.action !== 'start' && data.action !== 'complete')
    throw new HTTPError(422, 'Retry with the same care action identifier.');
  const at = now.toISOString();
  const current = contextFor(store, profile, now);
  const prior = data.action === 'complete' ? store.sessions.get(data.id) : undefined;
  const safety = evaluateClinicalSafety({
    mode: profile.mode,
    currentOrRecentPregnancy:
      current.currentOrRecentPregnancy ||
      (data.action === 'complete' && data.currentOrRecentPregnancy),
    minimumLevel: data.action === 'complete' ? data.minimumLevel : undefined,
    painLevel:
      data.action === 'start'
        ? data.pain_before
        : data.action === 'complete'
          ? data.pain_after
          : null,
    text:
      data.action === 'complete'
        ? (data.notes ?? (prior?.profile_id === owner ? prior.notes : undefined))
        : undefined,
  });
  const { value: session, receipt } = oncePerEvent(
    scope,
    data.action,
    { device, ...data },
    capture,
    () => {
      verifyEpisode(scope, capture);
      if (openNotice(db, owner))
        throw new HTTPError(409, 'Read the urgent guidance before continuing with care.');
      if (data.action === 'start') {
        const existing = readTimer(db, owner);
        if (existing) {
          const value = store.sessions.get(existing.session_id);
          if (!value || value.profile_id !== owner)
            throw new HTTPError(409, 'Check your active session.');
          return { id: value.id, value, existing: true };
        }
        const activity = current.care.find((a) => a.id === data.activity_id);
        if (
          !activity ||
          (data.excludeCyclePhase &&
            (!activity.pregnancySafe || activity.trimestersAllowed.length !== 3))
        )
          throw new HTTPError(400, 'This activity is unavailable in your current mode.');
        const value = store.sessions.create({
          id: randomUUID(),
          profile_id: owner,
          activity_id: activity.id,
          activity_title: activity.title,
          phase_or_trimester: current.pregnancy
            ? 'Trimester ' + current.pregnancy.trimester
            : data.excludeCyclePhase
              ? current.status
              : (current.cycle?.phase ?? current.status),
          started_at: at,
          completed_at: null,
          pain_before: data.pain_before,
          pain_after: null,
          helped: null,
          notes: '',
        });
        db.prepare("INSERT INTO care_timers VALUES(?,?,'running',0,?,?,?,1,?,?)").run(
          value.id,
          owner,
          activity.durationMinutes * 60000,
          at,
          device,
          actionId,
          actionId,
        );
        return { id: value.id, value };
      }
      const session = store.sessions.get(data.id);
      if (!session || session.profile_id !== owner)
        throw new HTTPError(404, 'Session unavailable.');
      const row = readTimer(db, owner, data.id);
      if (!row || session.completed_at || row.state === 'cancelled' || row.state === 'completed')
        throw new HTTPError(409, 'This session has ended. Review your history.');
      const active = current.care.find((a) => a.id === session.activity_id);
      const eligible = active && sourceMatches(store, owner, data.id, current, true);
      if (data.action !== 'cancel' && !eligible)
        throw new HTTPError(
          409,
          'Tracking changed. Check your activity options before continuing.',
        );
      if ((data.revision ?? 1) !== row.revision)
        throw new HTTPError(412, 'This timer changed. Check its latest state.');
      if (
        data.action !== 'handoff' &&
        row.device_id !== device &&
        !(data.action === 'cancel' && !eligible)
      )
        throw new HTTPError(409, 'Continue the existing session on this device first.');
      if (at < row.changed_at)
        throw new HTTPError(409, 'The timer clock is unavailable. Refresh before continuing.');
      const elapsed = progress(row, now);
      let duration = row.duration_ms;
      let state: NonNullable<ReturnType<typeof readTimer>>['state'] = row.state;
      let value = session;
      switch (data.action) {
        case 'handoff':
          if (row.device_id === device)
            throw new HTTPError(409, 'This device already controls the timer.');
          if (state === 'running') state = 'paused';
          break;
        case 'pause':
          if (state !== 'running') throw new HTTPError(409, 'Only a running timer can be paused.');
          state = 'paused';
          break;
        case 'resume':
          if (state !== 'paused' || elapsed >= duration)
            throw new HTTPError(409, 'This timer cannot be resumed.');
          state = 'running';
          break;
        case 'extend':
          if (
            !active?.canExtend ||
            state === 'stopped' ||
            duration >= active.durationMinutes * 60000 + 300000
          )
            throw new HTTPError(409, 'This activity cannot be extended further.');
          duration += 60000;
          break;
        case 'stop':
          if (state === 'stopped') throw new HTTPError(409, 'This timer has already stopped.');
          state = 'stopped';
          break;
        case 'cancel':
          state = 'cancelled';
          break;
        case 'complete':
          if (
            capture &&
            capture.occurredAt < session.started_at &&
            Date.parse(session.started_at) - Date.parse(capture.occurredAt) > 300000
          )
            throw new HTTPError(422, 'Check when you finished this session.');
          state = 'completed';
          value = store.sessions.update(data.id, {
            pain_after: data.pain_after,
            helped: data.helped,
            notes: data.notes ?? session.notes,
            completed_at: at,
          });
          db.prepare('UPDATE brief_files SET outdated=1 WHERE profile_id=?').run(owner);
          break;
      }
      const write = db
        .prepare(
          `UPDATE care_timers SET state=?,elapsed_ms=?,duration_ms=?,device_id=?,changed_at=?,action_id=?,revision=revision+1
     WHERE profile_id=? AND session_id=? AND revision=?`,
        )
        .run(state, elapsed, duration, device, at, actionId, owner, data.id, row.revision);
      if (write.changes !== 1)
        throw new HTTPError(412, 'Review the latest timer before continuing.');
      if (state === 'completed' || state === 'cancelled') invalidatePatterns(db, owner);
      if (state === 'completed') {
        if (!scope.consent.demonstration) requireReading(db, owner, safety, now);
        if (safety.level !== 'urgent') enqueueMemory(scope, data.id, capture?.occurredAt ?? at);
      }
      return { id: data.id, value };
    },
    (id) => store.sessions.get(id),
  );
  const row = readTimer(db, owner, session.id);
  if (!row) throw new HTTPError(409, 'Check your current session in Care.');
  const existing = data.action === 'start' && row.start_action !== actionId;
  if (!receipt.replayed && !existing) {
    if (safety.level === 'urgent') alertUrgent(scope, owner, safety);
    events.emit({ type: 'history_changed', profileId: owner });
  }
  const memoryStatus =
    data.action === 'complete' && safety.level !== 'urgent' && !openNotice(db, owner)
      ? await committedMemory(scope, session.id)
      : 'off';
  return {
    session,
    receipt,
    safety,
    existing,
    timer: clockView(row, now, device),
    accepted: row.action_id === actionId,
    memoryStatus,
    memorySynced: memoryStatus === 'complete',
  };
}
