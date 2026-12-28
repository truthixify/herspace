import type { Tables } from '../src/storage/repositories.js';

export const now = '2026-12-28T12:00:00.000Z';
const stamp = { created_at: now };
const owned = { profile_id: 'profile' };
const entry = { ...owned, ...stamp };
export const profile: Tables['profile'] = {
  id: 'profile',
  display_name: 'Example',
  mode: 'cycle',
  timezone: 'UTC',
  average_cycle_length: 28,
  average_period_length: 5,
  last_period_start: '2026-12-27',
  lmp_date: null,
  due_date: null,
  voice_enabled: 1,
  quiet_hours_start: '22:00',
  quiet_hours_end: '07:00',
  ...stamp,
  updated_at: now,
};
export const period: Tables['cycle_periods'] = {
  id: 'period',
  ...entry,
  start_date: '2026-12-27',
  end_date: null,
  flow_intensity: 'light',
  notes: '',
};
export const log: Tables['daily_logs'] = {
  id: 'log',
  ...entry,
  log_date: '2026-12-28',
  mood: 'calm',
  energy_level: 3,
  pain_level: 5,
  sleep_hours: 7.5,
  hydration_glasses: 4,
  symptoms_json: ['cramps', 'lower_back_pain'],
  fetal_kicks: null,
  free_text: '',
};
export const session: Tables['relief_sessions'] = {
  id: 'session',
  ...owned,
  activity_id: 'heat-wrap',
  activity_title: 'Warm wrap',
  phase_or_trimester: 'menstrual',
  started_at: '2026-12-28T11:50:00.000Z',
  completed_at: now,
  pain_before: 7,
  pain_after: 3,
  helped: 1,
  notes: '',
};
export const conversation: Tables['conversations'] = {
  id: 'turn',
  ...entry,
  role: 'companion',
  input_mode: 'text',
  transcript: 'I have cramps',
  reply_text: 'Would you like a timer?',
  audio_available: 0,
  safety_level: 'normal',
  cited_memory_ids_json: ['session'],
  cited_record_ids_json: [],
  suggested_activities_json: ['heat-wrap'],
};
export const record: Tables['medical_records'] = {
  id: 'record',
  ...entry,
  box_file_id: '17',
  filename: 'Lab.pdf',
  record_kind: 'lab_panel',
  recorded_date: '2026-11-14',
  extracted_text: 'Ferritin 11 ng/mL L',
  biomarkers_json: [{ name: 'Ferritin', value: 11, unit: 'ng/mL', flag: 'low' }],
  summary: 'Ferritin flagged low',
  pinecone_synced: 0,
};
export const reminder: Tables['reminders'] = {
  id: 'nudge',
  ...entry,
  kind: 'hydration',
  title: 'Water break',
  message: 'Time for a sip?',
  due_at: now,
  status: 'scheduled',
  delivered_at: null,
};
export const trace: Tables['connector_traces'] = {
  id: 'trace',
  ...stamp,
  provider: 'box',
  method: 'GET',
  gateway_path: '/box/demo/2.0/folders',
  status_code: 200,
  latency_ms: 12,
  outcome: 'preview_mock',
  note: '',
};

export const liveSettings = {
  HERSPACE_CONNECTOR_MODE: 'live',
  HERSPACE_BOX_CONN_ID: 'box-example',
  HERSPACE_PINECONE_CONN_ID: 'pinecone-example',
  HERSPACE_DEEPGRAM_CONN_ID: 'voice-example',
  HERSPACE_LLM_CONN_ID: 'model-example',
  HERSPACE_LLM_MODEL: 'example-model',
};
