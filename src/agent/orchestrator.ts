import { compareReply } from '../qualification/activity.js';
import { saveTurn, reviewOf, assertCorrection, type Correction } from '../storage/turns.js';
import { reportQuestion, vaultQuestion } from './topic.js';
import { recallHistory, checkReference } from './recall.js';
import { saveAssistance } from '../storage/assistance.js';
import { saveEvidence, lookupEvidence } from '../storage/citations.js';
import { openNotice, requireReading } from '../storage/notices.js';
import { localTime } from '../domain/dates.js';
import { modelApproved } from '../vault/review.js';
import { sourceMatches, latestEpisode, trackingFor } from '../storage/episodes.js';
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
import { enqueueMemory, committedMemory } from './jobs.js';

interface Services {
  db: DatabaseSync;
  consent: ConsentLedger;
  store: Store;
  events: EventBus;
  voice: DeepgramVoiceClient;
  model: CompanionModel;
  memory: PineconeMemoryClient;
}
type Input = { spoken?: boolean } & (
  | { text: string; minimumLevel?: Safety['level'] }
  | { bytes: Uint8Array; mimeType: string; previewTranscript?: string }
);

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

export async function companionTurn(
  services: Services,
  profile: Profile,
  input: Input,
  now: Date,
  correction?: Correction,
) {
  let answered = false;
  const { store, memory, voice, model, events, consent } = services;
  const contentRevision = () =>
    Number(
      services.db
        .prepare('SELECT revision FROM schedule_versions WHERE profile_id=?')
        .get(profile.id)?.revision ?? 0,
    );
  const speechDeadline = performance.now() + 100000;
  const atStart = contentRevision();
  const maternal = trackingFor(
    store,
    profile,
    localTime(now, profile.timezone).date,
  ).currentOrRecentPregnancy;
  const review = () => {
    if (openNotice(services.db, profile.id))
      throw new HTTPError(409, 'Read the urgent guidance before continuing the conversation.');
  };
  const original = latestEpisode(services.db, profile.id);
  const isVoice = 'bytes' in input;
  if (isVoice) {
    review();
    consent.require('voice');
  }
  async function duringVoice<T>(output: boolean, work: (signal: AbortSignal) => Promise<T>) {
    const grant = consent.grant('voice');
    const controller = new AbortController();
    const unsubscribe = events.subscribe(profile.id, (event) => {
      if (
        event.type === 'safety_alert' ||
        (output && event.type === 'tracking_changed') ||
        (event.type === 'consents_changed' && consent.grant('voice') !== grant) ||
        (output &&
          event.type === 'history_changed' &&
          (event.datesChanged || !store.profiles.get(profile.id)?.voice_enabled))
      )
        controller.abort();
    });
    try {
      const result = await work(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      unsubscribe();
    }
  }
  const heard = isVoice
    ? await duringVoice(false, (signal) => voice.transcribeAudio({ ...input, signal }))
    : undefined;
  const transcript = isVoice ? heard!.transcript : input.text;
  const recognition = heard?.requestId ? { listenRequestId: heard.requestId } : {};
  const first = evaluateClinicalSafety({
    minimumLevel: isVoice ? undefined : input.minimumLevel,
    mode: profile.mode,
    currentOrRecentPregnancy: maternal,
    text: transcript,
  });
  let staleWarning: Safety | undefined;
  let modelGrant = 0;
  function confirmModelGrant() {
    if (modelGrant && consent.grant('model') !== modelGrant)
      throw new HTTPError(
        409,
        'Your sharing choice changed. Ask again with the current settings.',
        staleWarning?.guidance,
      );
  }
  function checkTracking() {
    if (correction) assertCorrection(services.db, profile.id, correction, answered);
    const current = latestEpisode(services.db, profile.id);
    if (
      atStart === contentRevision() &&
      original?.id === current?.id &&
      original?.revision === current?.revision
    )
      return;
    // A second device may widen the safety screen while recognition or a reply is in flight.
    // Recheck only the submitted words. The stale turn must never be committed or spoken.
    if (!maternal && first.level !== 'urgent' && !staleWarning) {
      const latest = store.profiles.get(profile.id);
      if (
        latest &&
        trackingFor(store, latest, localTime(now, latest.timezone).date).currentOrRecentPregnancy
      ) {
        const checked = evaluateClinicalSafety({
          mode: latest.mode,
          currentOrRecentPregnancy: true,
          text: transcript,
        });
        if (checked.level === 'urgent') {
          staleWarning = checked;
          alertUrgent(services, profile.id, checked);
        }
      }
    }
    confirmModelGrant();
    throw new HTTPError(
      409,
      'Your tracking preferences changed. Review them before sending another message.',
      staleWarning?.guidance,
    );
  }
  function urgentTurn(safety: Safety) {
    alertUrgent(services, profile.id, safety);
    const id = correction?.id ?? randomUUID();
    const replyText = safety.bannerBody!;
    try {
      checkTracking();
      transaction(services.db, () => {
        if (!consent.demonstration) requireReading(services.db, profile.id, safety, now);
        saveTurn(
          store,
          {
            id,
            profile_id: profile.id,
            role: 'companion',
            input_mode: isVoice ? 'voice' : 'text',
            transcript,
            reply_text: replyText,
            audio_available: 0,
            safety_level: 'urgent',
            cited_memory_ids_json: [],
            cited_record_ids_json: [],
            suggested_activities_json: [],
            created_at: now.toISOString(),
          },
          { correction, listen: heard?.requestId },
        );
      });
    } catch (error) {
      throw new HTTPError(
        error instanceof HTTPError ? error.status : 503,
        'The message was assessed but could not be saved.',
        safety.guidance ?? 'general',
      );
    }
    events.emit({ type: 'conversation_saved', profileId: profile.id, id });
    return {
      id,
      transcript,
      replyText,
      ...recognition,
      assistance: null,
      review: reviewOf(services.db, profile.id, id),
      audioType: null,
      audioBase64: null,
      safetyLevel: safety.level,
      safety,
      suggestedActivities: [],
      memoryCitations: [],
      recordCitations: [],
      memorySynced: false,
    };
  }
  if (first.level === 'urgent') return urgentTurn(first);
  review();
  const painLevel = Number(transcript.match(/\b(10|[0-9])\s*(?:\/|out of)\s*10\b/i)?.[1] ?? 0);
  checkTracking();
  const context = contextFor(store, profile, now, symptomTags(transcript));
  const aboutRecords = reportQuestion(transcript);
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
  const labs = aboutRecords ? recordCitations.flatMap((r) => r.biomarkers_json) : [];
  const initial = higherSafety(
    first,
    evaluateClinicalSafety({
      minimumLevel: isVoice ? undefined : input.minimumLevel,
      mode: profile.mode,
      currentOrRecentPregnancy: context.currentOrRecentPregnancy,
      text: transcript,
      painLevel,
      biomarkers: labs,
    }),
  );
  if (initial.level === 'urgent') return urgentTurn(initial);
  const reference =
    (globalThis.__HERSPACE_DEV__ && memory.preview) || vaultQuestion(transcript)
      ? undefined
      : await consent.whileCurrent(
          () => {
            checkTracking();
            review();
          },
          () => recallHistory(services, context, transcript),
        );
  const memoryCitations: MemoryCitation[] = reference?.match ? [reference.match] : [];
  if (
    globalThis.__HERSPACE_DEV__ &&
    memory.preview &&
    context.suggestions.length &&
    consent.allows('memory')
  ) {
    const query = { profileId: profile.id, queryText: transcript };
    const matches = await memory.recallMemories(query).catch(() => []);
    review();
    const eligible = (m: MemoryCitation) =>
      sourceMatches(store, profile.id, m.id, context, true) &&
      (m.kind !== 'relief_outcome' ||
        context.recentSessions.some(
          (s) =>
            s.id === m.id &&
            s.helped === 1 &&
            context.care.some(
              (activity) =>
                activity.id === s.activity_id &&
                activity.feedback === 1 &&
                activity.outcomeId === s.id,
            ),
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
  review();
  function checkDocuments() {
    checkTracking();
    review();
    checkReference(services, context, reference);
    if (globalThis.__HERSPACE_DEV__ && consent.demonstration) return;
    if (
      recordCitations.some(
        (r) =>
          !modelApproved(store, profile.id, r.id, consent) ||
          services.db
            .prepare(
              'SELECT revision FROM entry_sources WHERE profile_id=? AND source_id=? AND removed_at IS NULL',
            )
            .get(profile.id, r.id)?.revision !== r.revision,
      )
    )
      throw new HTTPError(
        409,
        'A report or sharing choice changed. Ask again with your current choices.',
      );
  }
  checkDocuments();
  const prompt = {
    reference: reference
      ? { text: reference.text, dateFirst: reference.dateFirst, id: reference.match?.id }
      : undefined,
    example: globalThis.__HERSPACE_DEV__ && consent.demonstration,
    context: {
      ...context,
      care: context.suggestions.length ? context.care : [],
      todayLog: globalThis.__HERSPACE_DEV__ && consent.demonstration ? context.todayLog : null,
      records: !reference && consent.allows('document-model') ? recordCitations : [],
    },
    text: transcript,
    memories: memoryCitations.filter(
      (m) => consent.canRecall(m.id, true) && !store.records.get(m.id),
    ),
    safety: initial,
  };
  modelGrant = consent.grant('model');
  const response = modelGrant
    ? prompt.context.records.length
      ? await consent.whileCurrent(checkDocuments, () =>
          consent.withDocument('document-model', () => model.reply(prompt)),
        )
      : await consent.whileCurrent(checkDocuments, () => model.reply(prompt))
    : model.local(prompt, consent.modelUnavailable() ? 'unavailable' : 'off');
  const confirmChoice = () => {
    confirmModelGrant();
    if (response.assistance.kind !== 'assisted') return;
    const id = response.assistance.selection.activityId;
    if (id) {
      const current = contextFor(store, profile, now, symptomTags(transcript));
      if (
        !current.suggestions.length ||
        !current.care.some((a) => a.id === id && a.feedback !== -1)
      )
        throw new HTTPError(
          409,
          'Your activity choices changed. Ask again with the latest feedback.',
        );
    }
  };
  checkTracking();
  confirmChoice();
  checkDocuments();
  if (!consent.allows('memory')) memoryCitations.length = 0;
  const candidate = sanitizeCompanionReply(response.text, initial);
  review();
  const safety = higherSafety(
    initial,
    evaluateClinicalSafety({
      mode: profile.mode,
      currentOrRecentPregnancy: context.currentOrRecentPregnancy,
      text: candidate,
    }),
  );
  if (safety.level === 'urgent') return urgentTurn(safety);
  const activities = response.activities;
  const replyText = safety === initial ? candidate : sanitizeCompanionReply(response.text, safety);
  if (response.assistance.kind === 'assisted')
    compareReply(services.db, () => {
      const local = model.local(prompt);
      return (
        sanitizeCompanionReply(local.text, safety) !== replyText ||
        local.activities.map((a) => a.id).join(',') !== activities.map((a) => a.id).join(',')
      );
    });
  const requested = input.spoken === true || (globalThis.__HERSPACE_DEV__ && consent.demonstration);
  const maySpeak = () =>
    requested &&
    profile.voice_enabled &&
    store.profiles.get(profile.id)?.voice_enabled &&
    consent.allows('voice');
  function checkSpeech() {
    checkTracking();
    checkDocuments();
    review();
    confirmChoice();
    if (!maySpeak()) throw new HTTPError(409, 'Spoken replies are off.');
  }
  const speak = async () => {
    if (!maySpeak() || Array.from(replyText).length > 600) return null;
    const result = await duringVoice(true, (signal) =>
      consent.whileCurrent(checkSpeech, () =>
        voice.synthesizeSpeech({
          text: replyText,
          signal,
          timeoutMs: Math.min(15000, Math.floor(speechDeadline - performance.now())),
        }),
      ),
    );
    checkSpeech();
    return result;
  };
  let speech = await speak().catch(() => null);
  checkTracking();
  checkDocuments();
  review();
  const id = correction?.id ?? randomUUID();
  const usedMemory = memoryCitations.filter(
    (m) => m.id === response.usedMemory && consent.canRecall(m.id),
  );
  const visibleRecords = recordCitations.filter(
    (r) =>
      r.id === response.usedRecord &&
      ((globalThis.__HERSPACE_DEV__ && consent.demonstration) ||
        modelApproved(store, profile.id, r.id, consent)),
  );
  transaction(services.db, () => {
    review();
    const turn = saveTurn(
      store,
      {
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
      },
      {
        correction,
        listen: heard?.requestId,
        speech: speech?.requestId,
        reportRevision: visibleRecords[0]?.revision,
      },
    );
    confirmChoice();
    saveAssistance(services.db, profile.id, id, response.assistance, response.proof);
    if (reference) saveEvidence(services.db, profile.id, id, reference.evidence);
    if (
      context.remindersEnabled &&
      painLevel >= 6 &&
      Date.parse(turn.created_at) + 7200000 > now.getTime()
    )
      schedulePainCheck(store, profile.id, id, turn.created_at);
    enqueueMemory(
      { ...services, now, profile },
      id,
      correction ? now.toISOString() : turn.created_at,
    );
  });
  answered = true;
  const memorySynced = (await committedMemory({ ...services, now, profile }, id)) === 'complete';
  checkTracking();
  checkDocuments();
  review();
  if (speech && !maySpeak()) speech = null;
  events.emit({ type: 'conversation_saved', profileId: profile.id, id });
  return {
    id,
    transcript,
    replyText,
    ...recognition,
    ...(speech?.requestId ? { speakRequestId: speech.requestId } : {}),
    audioBase64: speech?.audioBytes.toString('base64') ?? null,
    audioType: speech?.contentType ?? null,
    safetyLevel: safety.level,
    safety,
    suggestedActivities: activities,
    assistance: response.assistance,
    review: reviewOf(services.db, profile.id, id),
    lookup: lookupEvidence(store, profile.id, id),
    memoryCitations: usedMemory,
    recordCitations: visibleRecords,
    memorySynced,
  };
}
