import { modelApproved } from '../vault/review.js';
import { sourceMatches, latestEpisode } from '../storage/episodes.js';
import { HTTPError } from '../server/http.js';
import type { ConsentLedger } from '../domain/consent.js';
import { randomUUID } from 'node:crypto';
import type { DeepgramVoiceClient } from '../connectors/deepgram.js';
import type { CompanionModel } from '../connectors/llm.js';
import type { MemoryCitation, PineconeMemoryClient } from '../connectors/pinecone.js';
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
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../storage/db.js';
import { enqueueMemory, processMemory } from './jobs.js';

interface Services {
  db: DatabaseSync;
  consent: ConsentLedger;
  store: Store;
  events: EventBus;
  voice: DeepgramVoiceClient;
  model: CompanionModel;
  memory: PineconeMemoryClient;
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

export function alertUrgent(services: Pick<Services, 'events'>, profileId: string, safety: Safety) {
  services.events.emit({ type: 'safety_alert', profileId, safety });
}

export async function companionTurn(services: Services, profile: Profile, input: Input, now: Date) {
  const { store, memory, voice, model, events, consent } = services;
  const contentRevision = () =>
    Number(
      services.db
        .prepare('SELECT revision FROM schedule_versions WHERE profile_id=?')
        .get(profile.id)?.revision ?? 0,
    );
  const atStart = contentRevision();
  const original = latestEpisode(services.db, profile.id);
  function checkTracking() {
    const current = latestEpisode(services.db, profile.id);
    if (
      atStart !== contentRevision() ||
      original?.id !== current?.id ||
      original?.revision !== current?.revision
    )
      throw new HTTPError(
        409,
        'Your tracking preferences changed. Review them before sending another message.',
      );
  }
  const isVoice = 'bytes' in input;
  if (isVoice) consent.require('voice');
  const transcript = isVoice ? (await voice.transcribeAudio(input)).transcript : input.text;
  const painLevel = Number(transcript.match(/\b(10|[0-9])\s*(?:\/|out of)\s*10\b/i)?.[1] ?? 0);
  checkTracking();
  const context = contextFor(store, profile, now, symptomTags(transcript));
  const aboutRecords =
    /record|lab|test |blood|ferritin|hemoglobin|tsh|iron|thyroid|brief|visit|appointment|report/i.test(
      transcript,
    );
  const recordCitations = context.records
    .filter(
      (r) =>
        ((globalThis.__HERSPACE_DEV__ && consent.demonstration) || aboutRecords) &&
        r.record_kind !== 'visit_brief' &&
        (globalThis.__HERSPACE_DEV__ && consent.demonstration
          ? r.reviewStatus === 'reviewed'
          : modelApproved(store, profile.id, r.id, consent)),
    )
    .slice(0, 3);
  const labs = /lab|test |blood|ferritin|hemoglobin|tsh|iron/i.test(transcript)
    ? recordCitations.flatMap((r) => r.biomarkers_json)
    : [];
  const initial = evaluateClinicalSafety({
    minimumLevel: isVoice ? undefined : input.minimumLevel,
    mode: profile.mode,
    currentOrRecentPregnancy: context.currentOrRecentPregnancy,
    text: transcript,
    painLevel,
    biomarkers: labs,
  });
  const initialUrgent = initial.level === 'urgent';
  const memoryCitations: MemoryCitation[] = [];
  if (!initialUrgent && context.suggestions.length && consent.allows('memory')) {
    const query = { profileId: profile.id, queryText: transcript };
    const matches = await memory.recallMemories(query).catch(() => []);
    const eligible = (m: MemoryCitation) =>
      sourceMatches(store, profile.id, m.id, context, true) &&
      (m.kind !== 'relief_outcome' ||
        context.recentSessions.some(
          (s) =>
            s.id === m.id &&
            s.helped === 1 &&
            context.care.some((activity) => activity.id === s.activity_id),
        ));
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
  checkTracking();
  const prompt = {
    example: globalThis.__HERSPACE_DEV__ && consent.demonstration,
    context: {
      ...context,
      care: context.suggestions.length ? context.care : [],
      todayLog: globalThis.__HERSPACE_DEV__ && consent.demonstration ? context.todayLog : null,
      records: consent.allows('document-model') ? recordCitations : [],
    },
    text: transcript,
    memories: memoryCitations.filter(
      (m) =>
        consent.canRecall(m.id, true) &&
        (!store.records.get(m.id) || recordCitations.some((r) => r.id === m.id)),
    ),
    safety: initial,
  };
  const response = initialUrgent
    ? { text: initial.bannerBody!, activities: [], usedMemory: undefined, usedRecord: undefined }
    : consent.allows('model')
      ? prompt.context.records.length
        ? await consent.withDocument('document-model', () => model.reply(prompt))
        : await model.reply(prompt)
      : model.local(prompt);
  checkTracking();
  if (!consent.allows('memory')) memoryCitations.length = 0;
  const candidate = sanitizeCompanionReply(response.text, initial);
  const safety = initialUrgent
    ? initial
    : higherSafety(
        initial,
        evaluateClinicalSafety({
          mode: profile.mode,
          currentOrRecentPregnancy: context.currentOrRecentPregnancy,
          text: candidate,
        }),
      );
  const urgent = safety.level === 'urgent';
  if (urgent) {
    alertUrgent(services, profile.id, safety);
    memoryCitations.length = 0;
  }
  const activities = urgent ? [] : response.activities;
  const replyText = safety === initial ? candidate : sanitizeCompanionReply(response.text, safety);
  const speech =
    profile.voice_enabled && !urgent && consent.allows('voice')
      ? await voice.synthesizeSpeech({ text: replyText }).catch(() => null)
      : null;
  checkTracking();
  const id = randomUUID();
  const usedMemory = urgent
    ? []
    : memoryCitations.filter((m) => m.id === response.usedMemory && consent.canRecall(m.id));
  const visibleRecords = urgent
    ? []
    : recordCitations.filter(
        (r) =>
          r.id === response.usedRecord &&
          ((globalThis.__HERSPACE_DEV__ && consent.demonstration) ||
            modelApproved(store, profile.id, r.id, consent)),
      );
  transaction(services.db, () => {
    const turn = store.conversations.create({
      id,
      profile_id: profile.id,
      role: 'companion',
      input_mode: isVoice ? 'voice' : 'text',
      transcript,
      reply_text: replyText,
      audio_available: speech ? 1 : 0,
      safety_level: safety.level,
      cited_memory_ids_json: usedMemory.map((m) => m.id),
      cited_record_ids_json: visibleRecords.map((r) => r.id),
      suggested_activities_json: activities.map((a) => a.id),
      created_at: now.toISOString(),
    });
    if (!urgent && context.remindersEnabled && painLevel >= 6)
      schedulePainCheck(store, profile.id, id, turn.created_at);
    if (!urgent) enqueueMemory({ ...services, now, profile }, id, turn.created_at);
  });
  const memorySynced = (await processMemory({ ...services, now, profile }, id)) === 'complete';
  checkTracking();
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
    memoryCitations: usedMemory,
    recordCitations: visibleRecords,
    memorySynced,
  };
}
