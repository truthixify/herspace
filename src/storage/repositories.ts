import { pregnancyContext } from '../domain/tracking.js';
import { namedTimeZone } from '../domain/time-zone.js';
import { declinedAnswers, cravings } from '../domain/check-in.js';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';

const id = z.string().min(1);
const date = z.iso.date();
const instant = z.iso.datetime();
const bit = z.union([z.literal(0), z.literal(1)]);
export const pain = z.int().min(0).max(10);
const hour = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const identity = { id, profile_id: id };
const created_at = instant;
const ids = z.array(id);
export const biomarkerSchema = z.object({
  name: id,
  value: z.union([z.number(), id]),
  unit: z.string(),
  flag: z.enum(['low', 'normal', 'high', 'info']),
});
export const schemas = {
  profile: z.object({
    id,
    display_name: z.string(),
    mode: z.enum(['cycle', 'pregnancy']),
    tracking_preference: z.enum(['cycle', 'wellbeing']).nullable().optional(),
    cycle_hold: z.uuid().nullable().optional(),
    cycle_confirmed_at: instant.nullable().optional(),
    timezone: namedTimeZone,
    average_cycle_length: z.int().min(21).max(45),
    average_period_length: z.int().min(1).max(14),
    last_period_start: date.nullable(),
    lmp_date: date.nullable(),
    due_date: date.nullable(),
    voice_enabled: bit,
    quiet_hours_start: hour,
    quiet_hours_end: hour,
    created_at,
    updated_at: instant,
  }),
  cycle_periods: z.object({
    ...identity,
    start_date: date,
    end_date: date.nullable(),
    flow_intensity: z.enum(['spotting', 'light', 'medium', 'heavy']),
    notes: z.string(),
    created_at,
  }),
  daily_logs: z.object({
    ...identity,
    log_date: date,
    mood: z.enum(['calm', 'happy', 'sensitive', 'anxious', 'low', 'exhausted']).nullable(),
    energy_level: z.int().min(1).max(5).nullable(),
    pain_level: pain.nullable(),
    sleep_hours: z.number().min(0).max(24).nullable(),
    hydration_glasses: z.int().nonnegative().nullable(),
    symptoms_json: ids,
    pregnancy_context: pregnancyContext.nullable().optional(),
    declined_json: declinedAnswers.optional(),
    cravings: cravings.optional(),
    fetal_kicks: z.int().nonnegative().nullable(),
    free_text: z.string(),
    created_at,
  }),
  relief_sessions: z.object({
    ...identity,
    activity_id: id,
    activity_title: id,
    phase_or_trimester: id,
    started_at: instant,
    completed_at: instant.nullable(),
    pain_before: pain.nullable(),
    pain_after: pain.nullable(),
    helped: z.union([z.literal(-1), bit]).nullable(),
    notes: z.string(),
  }),
  conversations: z.object({
    ...identity,
    role: z.enum(['user', 'companion']),
    input_mode: z.enum(['text', 'voice']),
    transcript: z.string(),
    reply_text: z.string(),
    audio_available: bit,
    safety_level: z.enum(['normal', 'caution', 'urgent']),
    cited_memory_ids_json: ids,
    cited_record_ids_json: ids,
    suggested_activities_json: ids,
    created_at,
  }),
  medical_records: z.object({
    ...identity,
    box_file_id: id,
    filename: id,
    record_kind: z.enum(['lab_panel', 'ultrasound', 'prescription', 'visit_brief', 'other']),
    recorded_date: date,
    extracted_text: z.string(),
    biomarkers_json: z.array(biomarkerSchema),
    summary: z.string(),
    pinecone_synced: bit,
    created_at,
  }),
  reminders: z.object({
    ...identity,
    kind: z.enum([
      'period_upcoming',
      'hydration',
      'relief_checkin',
      'prenatal_vitamin',
      'appointment_prep',
      'gentle_checkin',
    ]),
    title: id,
    message: id,
    due_at: instant,
    status: z.enum(['scheduled', 'delivered', 'acknowledged', 'snoozed']),
    created_at,
    delivered_at: instant.nullable(),
  }),
  connector_traces: z.object({
    id,
    provider: z.enum(['box', 'deepgram', 'pinecone', 'llm', 'workos']),
    method: id,
    gateway_path: id,
    status_code: z.int().min(0).max(599),
    latency_ms: z.int().nonnegative(),
    outcome: z.enum([
      'ok',
      'blocked_by_gateway',
      'error',
      ...(globalThis.__HERSPACE_DEV__ ? ['preview_mock' as const] : []),
    ]),
    note: z.string(),
    created_at,
  }),
};

export type Tables = { [K in keyof typeof schemas]: z.infer<(typeof schemas)[K]> };
export type Profile = Tables['profile'];
export type Biomarker = z.infer<typeof biomarkerSchema>;
export type DailyLog = Tables['daily_logs'];
export type ReliefSession = Tables['relief_sessions'];
export type MedicalRecord = Tables['medical_records'];
export type Reminder = Tables['reminders'];
export type Trace = Tables['connector_traces'];

function encode(value: unknown) {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  return JSON.stringify(value);
}

function repository<T extends { id: string }>(
  db: DatabaseSync,
  table: keyof Tables,
  schema: z.ZodType<T>,
) {
  function decode(row: Record<string, SQLOutputValue>): T {
    for (const [key, value] of Object.entries(row)) {
      if (key.endsWith('_json') && typeof value === 'string') row[key] = JSON.parse(value);
    }
    return schema.parse(row);
  }
  function get(rowId: string) {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(rowId);
    return row && decode(row);
  }
  function list(where: Partial<T> = {}, limit = -1) {
    const filters = Object.entries(where);
    const columns = new Set(
      db
        .prepare(`SELECT * FROM ${table} LIMIT 0`)
        .columns()
        .map((col) => col.name),
    );
    if (filters.some(([key]) => !columns.has(key))) throw new Error('Unknown filter column');
    const clause = filters.length
      ? 'WHERE ' + filters.map(([key]) => key + ' IS ?').join(' AND ')
      : '';
    return db
      .prepare(`SELECT * FROM ${table} ${clause} ORDER BY rowid DESC LIMIT ?`)
      .all(...filters.map(([, value]) => encode(value)), limit)
      .map(decode);
  }
  return {
    connection: () => db,
    get,
    list,
    create(input: T) {
      const row = schema.parse(input);
      const keys = Object.keys(row);
      db.prepare(
        `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
      ).run(...Object.values(row).map(encode));
      return row;
    },
    update(rowId: string, patch: Partial<Omit<T, 'id' | 'profile_id'>>) {
      const existing = get(rowId);
      if (!existing) throw new Error('Row does not exist');
      const row = schema.parse({
        ...existing,
        ...patch,
        id: rowId,
        ...('profile_id' in existing ? { profile_id: existing.profile_id } : {}),
      });
      const entries = Object.entries(row).filter(([key]) => key !== 'id' && key !== 'profile_id');
      db.prepare(
        `UPDATE ${table} SET ${entries.map(([key]) => key + '=?').join(',')} WHERE id=?`,
      ).run(...entries.map(([, value]) => encode(value)), rowId);
      return row;
    },
    delete(rowId: string) {
      return db.prepare(`DELETE FROM ${table} WHERE id=?`).run(rowId).changes === 1;
    },
  };
}

export function repositories(db: DatabaseSync) {
  return {
    profiles: repository(db, 'profile', schemas.profile),
    periods: repository(db, 'cycle_periods', schemas.cycle_periods),
    logs: repository(db, 'daily_logs', schemas.daily_logs),
    sessions: repository(db, 'relief_sessions', schemas.relief_sessions),
    conversations: repository(db, 'conversations', schemas.conversations),
    records: repository(db, 'medical_records', schemas.medical_records),
    reminders: repository(db, 'reminders', schemas.reminders),
    traces: repository(db, 'connector_traces', schemas.connector_traces),
  };
}

export type Store = ReturnType<typeof repositories>;
