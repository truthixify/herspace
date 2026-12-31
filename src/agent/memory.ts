import { recordView } from '../vault/review.js';
import type { Memory, PineconeMemoryClient } from '../connectors/pinecone.js';
import type { DailyLog, MedicalRecord, ReliefSession, Store } from '../storage/repositories.js';

export function memoryTopics(text: string) {
  const topics = text
    .toLowerCase()
    .match(
      /\b(?:cramps?|pain|back|headache|nausea|bloating|bleeding|spotting|sleep|tired|fatigue|stress|anxiety|mood|cravings?|hydration|period|cycle|appointment|movement|walking|heat|breathing|stretching|relief|exercise)\b/g,
    );
  return [...new Set(topics)].join(', ');
}

export function outcomeMemory(s: ReliefSession): Memory {
  const recordedDate = (s.completed_at ?? s.started_at).slice(0, 10);
  return {
    id: s.id,
    profileId: s.profile_id,
    kind: 'relief_outcome',
    text: `${s.activity_title}. Pain ${s.pain_before ?? 'unrated'} to ${s.pain_after ?? 'unrated'}. ${s.notes}`,
    metadata: {
      recordedDate,
      activity: s.activity_id,
      ...(s.helped !== null ? { helped: s.helped } : {}),
      ...(s.pain_before !== null ? { pain_before: s.pain_before } : {}),
      ...(s.pain_after !== null ? { pain_after: s.pain_after } : {}),
    },
  };
}

export function outcomeSummary(session: ReliefSession, date: string): Memory {
  const outcome = outcomeMemory({ ...session, notes: memoryTopics(session.notes) });
  outcome.metadata.recordedDate = date;
  if (session.helped !== null)
    outcome.text +=
      session.helped === 1
        ? ' Reported helpful.'
        : session.helped === -1
          ? ' Reported unhelpful.'
          : ' Unsure whether it helped.';
  outcome.text = outcome.text.replace(/\s+/g, ' ').trim();
  return outcome;
}

export function logMemory(l: DailyLog, pregnancy: boolean): Memory {
  return {
    id: l.id,
    profileId: l.profile_id,
    kind: pregnancy ? 'pregnancy_note' : 'symptom_episode',
    text: [
      ...l.symptoms_json.map((s) => s.replaceAll('_', ' ')),
      l.mood,
      l.free_text,
      l.cravings ? 'Craving ' + l.cravings : null,
      l.energy_level !== null ? 'energy ' + l.energy_level : null,
      l.sleep_hours !== null ? 'sleep hours ' + l.sleep_hours : null,
      l.hydration_glasses !== null ? 'glasses of water ' + l.hydration_glasses : null,
      l.pain_level !== null ? 'pain ' + l.pain_level : null,
      l.fetal_kicks !== null ? 'movements ' + l.fetal_kicks : null,
    ]
      .filter(Boolean)
      .join(', '),
    metadata: { recordedDate: l.log_date },
  };
}

export async function remember(memory: PineconeMemoryClient, entry: Memory) {
  try {
    await memory.upsertMemory(entry);
    return true;
  } catch {
    return false;
  }
}

export async function indexRecord(
  store: Store,
  memory: PineconeMemoryClient,
  record: MedicalRecord,
) {
  const view = recordView(store, record);
  if (view.reviewStatus !== 'reviewed') return record;
  const synced = await remember(memory, {
    id: record.id,
    document: true,
    profileId: record.profile_id,
    kind: record.record_kind === 'ultrasound' ? 'pregnancy_note' : 'lab_finding',
    text: view.summary.slice(0, 1000),
    metadata: { recordedDate: record.recorded_date, revision: view.revision },
  });
  return store.records.update(record.id, { pinecone_synced: synced ? 1 : 0 });
}
