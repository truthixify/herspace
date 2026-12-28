import { randomUUID } from 'node:crypto';
import type { DeepgramVoiceClient } from '../connectors/deepgram.js';
import type { CompanionModel } from '../connectors/llm.js';
import type { MemoryCitation, PineconeMemoryClient } from '../connectors/pinecone.js';
import type { WorkOSAccess } from '../connectors/workos.js';
import type { EventBus } from '../domain/events.js';
import {
  evaluateClinicalSafety,
  higherSafety,
  sanitizeCompanionReply,
  type Safety,
} from '../domain/safety.js';
import { schedulePainCheck } from '../domain/scheduler.js';
import type { Profile, Store } from '../storage/repositories.js';
import { contextFor } from './context.js';
import { remember } from './memory.js';

interface Services {
  store: Store;
  events: EventBus;
  voice: DeepgramVoiceClient;
  model: CompanionModel;
  memory: PineconeMemoryClient;
  access: WorkOSAccess;
}
type Input =
  | { text: string; minimumLevel?: Safety['level'] }
  | { bytes: Uint8Array; mimeType: string; previewTranscript?: string };

function symptomTags(text: string) {
  const tags: Record<string, RegExp> = {
    cramps: /cramp/i,
    lower_back_pain: /back (?:pain|ache|cramp)|back hurts/i,
    headache: /headache/i,
    fatigue: /fatigue|exhaust|tired/i,
    nausea: /nause|queasy/i,
    bloating: /bloat/i,
    insomnia: /sleep|insomnia/i,
    anxiety: /anxious|worr/i,
  };
  return Object.keys(tags).filter((tag) => tags[tag]!.test(text));
}

export function alertUrgent(
  services: Pick<Services, 'events' | 'access'>,
  profileId: string,
  safety: Safety,
  now: Date,
) {
  services.events.emit({ type: 'safety_alert', profileId, safety });
  void services.access.audit('safety.urgent_escalated', now).catch(() => undefined);
}

export async function companionTurn(services: Services, profile: Profile, input: Input, now: Date) {
  const { store, memory, voice, model, events } = services;
  const isVoice = 'bytes' in input;
  const transcript = isVoice ? (await voice.transcribeAudio(input)).transcript : input.text;
  const painLevel = Number(transcript.match(/\b(10|[0-9])\s*(?:\/|out of)\s*10\b/i)?.[1] ?? 0);
  const context = contextFor(store, profile, now, symptomTags(transcript));
  const recordCitations = context.records
    .filter((r) => r.record_kind !== 'visit_brief')
    .slice(0, 3);
  const labs = /lab|test |blood|ferritin|hemoglobin|tsh|iron/i.test(transcript)
    ? recordCitations.flatMap((r) => r.biomarkers_json)
    : [];
  const initial = evaluateClinicalSafety({
    minimumLevel: isVoice ? undefined : input.minimumLevel,
    mode: profile.mode,
    text: transcript,
    painLevel,
    biomarkers: labs,
  });
  const initialUrgent = initial.level === 'urgent';
  const memoryCitations: MemoryCitation[] = [];
  if (!initialUrgent) {
    const query = { profileId: profile.id, queryText: transcript };
    const matches = await memory.recallMemories(query).catch(() => []);
    const eligible = (m: MemoryCitation) =>
      m.kind !== 'relief_outcome' ||
      context.recentSessions.some(
        (s) =>
          s.id === m.id &&
          s.helped === 1 &&
          context.care.some((activity) => activity.id === s.activity_id),
      );
    const useful = matches.filter((m) => m.score > 0 && eligible(m));
    if (
      !useful.some((m) => m.kind === 'relief_outcome') &&
      /pain|hurt|cramp|back|helped|relief|nausea|hips?/i.test(transcript)
    ) {
      const outcomes = await memory
        .recallMemories({ ...query, filterKind: 'relief_outcome' })
        .catch(() => []);
      const best = outcomes.find((m) => m.score > 0 && eligible(m));
      if (best) useful.unshift(best);
    }
    const kinds = new Set<string>();
    for (const entry of useful) {
      if (!kinds.has(entry.kind)) memoryCitations.push(entry);
      kinds.add(entry.kind);
    }
  }
  const response = initialUrgent
    ? { text: initial.bannerBody!, activities: [] }
    : await model.reply({ context, text: transcript, memories: memoryCitations, safety: initial });
  const candidate = sanitizeCompanionReply(response.text, initial);
  const safety = initialUrgent
    ? initial
    : higherSafety(initial, evaluateClinicalSafety({ mode: profile.mode, text: candidate }));
  const urgent = safety.level === 'urgent';
  if (urgent) {
    alertUrgent(services, profile.id, safety, now);
    memoryCitations.length = 0;
  }
  const activities = urgent ? [] : response.activities;
  const replyText = safety === initial ? candidate : sanitizeCompanionReply(response.text, safety);
  const speech =
    profile.voice_enabled && !urgent
      ? await voice.synthesizeSpeech({ text: replyText }).catch(() => null)
      : null;
  const id = randomUUID();
  const visibleRecords = urgent ? [] : recordCitations;
  const turn = store.conversations.create({
    id,
    profile_id: profile.id,
    role: 'companion',
    input_mode: isVoice ? 'voice' : 'text',
    transcript,
    reply_text: replyText,
    audio_available: speech ? 1 : 0,
    safety_level: safety.level,
    cited_memory_ids_json: memoryCitations.map((m) => m.id),
    cited_record_ids_json: visibleRecords.map((r) => r.id),
    suggested_activities_json: activities.map((a) => a.id),
    created_at: now.toISOString(),
  });
  if (!urgent && painLevel >= 6) schedulePainCheck(store, profile.id, id, turn.created_at);
  const memorySynced =
    !urgent &&
    (await remember(memory, {
      profileId: profile.id,
      id,
      kind: 'conversation_summary',
      text: transcript.slice(0, 500),
      metadata: { recordedDate: context.date },
    }));
  events.emit({ type: 'conversation_saved', profileId: profile.id, id });
  return {
    id,
    transcript,
    replyText,
    audioBase64: speech?.audioBytes.toString('base64') ?? null,
    audioType: speech?.contentType ?? null,
    safetyLevel: safety.level,
    safety,
    suggestedActivities: activities,
    memoryCitations,
    recordCitations: visibleRecords,
    memorySynced,
  };
}
