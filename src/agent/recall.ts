import type { MemoryCitation, PineconeMemoryClient } from '../connectors/pinecone.js';
import type { ConsentLedger } from '../domain/consent.js';
import type { Evidence } from '../storage/citations.js';
import { addDays, localTime } from '../domain/dates.js';
import { sourceMatches, trackingFor } from '../storage/episodes.js';
import { findSource } from '../storage/history.js';
import type { Store } from '../storage/repositories.js';
import { HTTPError } from '../server/http.js';
import { contextFor, type CompanionContext } from './context.js';
import { memoryTopics } from './memory.js';
import { recallConfirmedOutcome } from './jobs.js';

type Access = { store: Store; memory: PineconeMemoryClient; consent: ConsentLedger };
type Reference = { text: string; dateFirst?: string; evidence: Evidence; match?: MemoryCitation };
type Candidate = Reference & { reported: string; helpful: boolean };
const minimumMatchScore = 0.6;

export async function careCatalog(
  { store, consent, memory }: Access,
  context: CompanionContext,
  clock: () => Date,
) {
  const { profile, todayLog: log, care } = context;
  const owner = profile.id;
  if (
    !context.suggestions.length ||
    !log?.symptoms_json.length ||
    !sourceMatches(store, owner, log.id, context, true) ||
    !consent.allows('memory')
  )
    return care;
  const logRevision = findSource(store.profiles.connection(), owner, log.id)?.revision;
  if (!logRevision || !consent.canRecall(log.id, false, logRevision)) return care;
  const candidates = care.filter(
    (a) =>
      a.feedback === 1 &&
      a.outcomeId &&
      a.targetSymptoms.some((t) => log.symptoms_json.includes(t)) &&
      context.recentSessions.some(
        (s) => s.id === a.outcomeId && s.activity_id === a.id && s.helped === 1,
      ) &&
      consent.canRecall(a.outcomeId),
  );
  if (!candidates.length) return care;
  const queryText = log.symptoms_json
    .filter((t) => candidates.some((a) => a.targetSymptoms.includes(t)))
    .join(' ')
    .replaceAll('_', ' ');
  const verify = () => {
    const current = store.profiles.get(owner);
    if (!current || localTime(clock(), current.timezone).date !== context.date) throw changed();
    const tracking = trackingFor(store, current, context.date);
    if (
      tracking.trackingRevision !== context.trackingRevision ||
      tracking.pregnancyContext !== context.pregnancyContext ||
      tracking.status !== context.status ||
      !sourceMatches(store, owner, log.id, tracking, true) ||
      !consent.canRecall(log.id, false, logRevision) ||
      candidates.some((a) => !a.outcomeId || !consent.canRecall(a.outcomeId))
    )
      throw changed();
  };
  let matches: MemoryCitation[] = [];
  try {
    matches = await consent.whileCurrent(verify, () =>
      memory.recallMemories({
        profileId: owner,
        queryText,
        filterKind: 'relief_outcome',
      }),
    );
    verify();
  } catch {
    matches = [];
  }
  const current = store.profiles.get(owner);
  if (!current) throw changed();
  const latest = contextFor(store, current, clock());
  if (!latest.suggestions.length || latest.todayLog?.id !== log.id) return latest.care;
  const eligible = latest.care.find(
    (a) =>
      a.feedback === 1 &&
      candidates.some((original) => original.id === a.id && original.outcomeId === a.outcomeId) &&
      matches.some((m) => m.id === a.outcomeId && m.score !== null && m.score >= minimumMatchScore),
  );
  return eligible ? [eligible, ...latest.care.filter((a) => a.id !== eligible.id)] : latest.care;
}

const terms = (s: string) =>
  memoryTopics(
    s
      .toLowerCase()
      .replace(/\baches?\b/g, 'pain')
      .replace(/\bqueasy\b/g, 'nausea')
      .replace(/\bslept\b/g, 'sleep')
      .replace(/\bcramp\b/g, 'cramps'),
  )
    .split(', ')
    .filter(Boolean)
    .filter((t) => !['relief', 'exercise'].includes(t));
const monthNames = Array.from({ length: 12 }, (_, index) =>
  new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' })
    .format(Date.UTC(2000, index, 1))
    .toLowerCase(),
);
const calendarMention = new RegExp(
  '\\b(' + monthNames.join('|') + ')\\b(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?)?',
);

function constraints(question: string, today: string) {
  const lower = question.toLowerCase();
  const named = lower.match(calendarMention);
  const exact =
    named?.[1] && named[2] && named[3]
      ? named[3] +
        '-' +
        String(monthNames.indexOf(named[1]) + 1).padStart(2, '0') +
        '-' +
        named[2].padStart(2, '0')
      : undefined;
  const day =
    exact ??
    lower.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ??
    (/\byesterday\b/.test(lower)
      ? addDays(today, -1)
      : /\btoday\b/.test(lower)
        ? today
        : undefined);
  const specifics =
    lower.match(
      /\b(?:head|neck|shoulders?|arms?|wrists?|hands?|chest|breasts?|stomach|abdomen|abdominal|pelvis|pelvic|hips?|knees?|legs?|feet|ankles?|throat|ears?|eyes?|joints?|jaw|migraines?|vomiting|dizziness|constipation|diarrhea|insomnia|soreness|swelling|rash|itching|heartburn|acne|cough|cold|allergies)\b/g,
    ) ?? [];
  const matches = (label: string) =>
    specifics.every((word) =>
      new RegExp('\\b' + word + '\\b', 'i').test(label.replaceAll('_', ' ')),
    );
  const unclear =
    day === undefined &&
    ((!!named && (named[1] !== 'may' || !!named[2])) ||
      /\b(?:last (?:week|month|night|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|days? ago|weeks? ago|months? ago|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/.test(
        lower,
      ));
  return { day, matches, unclear };
}

const date = (d: string) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

export function historyIntent(question: string) {
  const care =
    /\b(?:helped|didn['’]?t help|worked|tried|feedback|relief|effective|care session|felt better|made a difference)\b/i.test(
      question,
    );
  const past =
    /\b(?:last time|before|previous|history|recorded|logged|earlier|when did I|recent|remember|last check.in|last session|have I ever)\b/i.test(
      question,
    );
  if (!care && !past) return;
  return care || /\b(?:try|session|activity)\b/i.test(question) ? 'care' : 'log';
}

function noMatch(route: Evidence['route'], weak = false): Reference {
  const text =
    route === 'paused'
      ? 'History search is paused.'
      : weak
        ? 'I couldn’t find a clear match.'
        : 'I couldn’t find a matching entry.';
  return {
    text,
    evidence: { route, basis: weak ? 'weak' : 'empty', source_id: null, revision: null },
  };
}

function* lookupIds(store: Store, context: CompanionContext, care: boolean, wanted?: string) {
  if (care) {
    for (const option of context.care) {
      const id = option.outcomeId ?? option.lastId;
      if (id) yield id;
    }
    return;
  }
  const rows = store.profiles
    .connection()
    .prepare(
      `SELECT source_id FROM entry_sources
    WHERE profile_id=? AND episode_id IS ? AND removed_at IS NULL AND kind IN ('log','movement')
      AND (? IS NULL OR local_date=?)
    ORDER BY local_date DESC,occurred_at DESC,source_id DESC`,
    )
    .iterate(context.profile.id, context.episodeId, wanted ?? null, wanted ?? null);
  for (const row of rows) yield String(row.source_id);
}

function select(
  { store, consent }: Access,
  context: CompanionContext,
  question: string,
  route: Evidence['route'],
  matches: MemoryCitation[],
  care: boolean,
) {
  const owner = context.profile.id;
  const db = store.profiles.connection();
  const topics = terms(question);
  const { day: wanted, matches: relevant, unclear } = constraints(question, context.date);
  if (unclear) return noMatch(route, true);
  const byId = new Map(matches.map((m) => [m.id, m]));
  const ids = route === 'memory' ? [...byId.keys()] : lookupIds(store, context, care, wanted);
  const possible: Candidate[] = [];
  let weak = false;
  for (const id of ids) {
    const row = findSource(db, owner, id);
    if (
      !row ||
      !sourceMatches(store, owner, id, context, true) ||
      (wanted && row.local_date !== wanted)
    )
      continue;
    const match = byId.get(id);
    if (route === 'memory') {
      if (
        !match ||
        !consent.canRecall(id, false, row.revision) ||
        match.recordedDate !== row.local_date
      )
        continue;
      if (match.score !== null && match.score < minimumMatchScore) {
        weak = true;
        continue;
      }
    }
    const evidence = { route, source_id: id, revision: row.revision };
    if (care && row.kind === 'care') {
      const session = store.sessions.get(id);
      if (
        !session?.completed_at ||
        session.profile_id !== owner ||
        (match && match.kind !== 'relief_outcome')
      )
        continue;
      const option = context.care.find((a) => a.id === session.activity_id);
      if (!option || (option.outcomeId ?? option.lastId) !== id) continue;
      const explicit = terms(session.notes + ' ' + session.activity_title);
      if (session.pain_before !== null || session.pain_after !== null) explicit.push('pain');
      if (
        !relevant(session.notes + ' ' + session.activity_title) ||
        topics.some((term) => !explicit.includes(term))
      ) {
        weak = true;
        continue;
      }
      const basis =
        session.helped === 1
          ? 'helped'
          : session.helped === -1
            ? 'unhelpful'
            : session.helped === 0
              ? 'unsure'
              : 'unrated';
      const title = session.activity_title;
      const observation =
        basis === 'helped'
          ? 'marked ' + title + ' as helpful'
          : basis === 'unhelpful'
            ? 'marked ' + title + ' as unhelpful'
            : basis === 'unsure'
              ? 'weren’t sure whether ' + title + ' helped'
              : 'finished ' + title + ' without rating it';
      const change =
        session.pain_before !== null && session.pain_after !== null
          ? ' Pain was ' +
            session.pain_before +
            ' before and ' +
            session.pain_after +
            ' after, out of 10.'
          : '';
      const limitation = option.lastId !== id ? ' Your latest session has no rating.' : '';
      const day = date(row.local_date);
      const text = 'You ' + observation + ' on ' + day + '.' + change + limitation;
      possible.push({
        evidence: { ...evidence, basis },
        text,
        dateFirst: 'On ' + day + ', you ' + observation + '.' + change + limitation,
        reported: session.completed_at,
        helpful: basis === 'helped',
        match: match ? { ...match, snippet: text } : undefined,
      });
    } else if (!care && (row.kind === 'log' || row.kind === 'movement')) {
      const log = store.logs.get(id);
      if (
        log?.profile_id !== owner ||
        (match && !['symptom_episode', 'pregnancy_note'].includes(match.kind))
      )
        continue;
      if (store.conversations.get('checkin-' + id)?.safety_level === 'urgent') continue;
      const explicit = terms([log.free_text, ...log.symptoms_json].join(' ').replaceAll('_', ' '));
      if (log.pain_level !== null) explicit.push('pain');
      if (log.sleep_hours !== null) explicit.push('sleep');
      if (log.fetal_kicks !== null) explicit.push('movement');
      if (log.mood !== null) explicit.push('mood');
      if (log.hydration_glasses !== null) explicit.push('hydration');
      if (log.cravings) explicit.push('cravings');
      if (
        !relevant([log.free_text, ...log.symptoms_json].join(' ')) ||
        topics.some((term) => !explicit.includes(term))
      ) {
        weak = true;
        continue;
      }
      const detail = topics.length ? ' about ' + topics.join(', ') : '';
      const text = 'You checked in' + detail + ' on ' + date(row.local_date) + '.';
      possible.push({
        evidence: { ...evidence, basis: 'observation' },
        text,
        reported: row.local_date + row.occurred_at,
        helpful: false,
        match: match ? { ...match, snippet: text } : undefined,
      });
      if (route !== 'memory') break;
    }
  }
  const preferHelpful =
    care &&
    !/\b(?:last time|last session|most recent)\b/i.test(question) &&
    /\b(?:helped|worked|felt better)\b/i.test(question);
  const ordered = possible.sort(
    (a, b) =>
      (preferHelpful ? Number(b.helpful) - Number(a.helpful) : 0) ||
      b.reported.localeCompare(a.reported) ||
      (b.match?.score ?? 0) - (a.match?.score ?? 0),
  );
  return ordered[0] ?? noMatch(route, weak);
}

function latestSession(store: Store, context: CompanionContext) {
  const db = store.profiles.connection();
  const owner = context.profile.id;
  const rows = db
    .prepare(
      `SELECT r.id FROM relief_sessions r JOIN entry_sources s
        ON s.profile_id=r.profile_id AND s.source_id=r.id
        WHERE r.profile_id=? AND s.kind='care' AND s.episode_id IS ? AND s.removed_at IS NULL
          AND r.completed_at IS NOT NULL
        ORDER BY r.completed_at DESC, s.received_at DESC, r.id DESC`,
    )
    .iterate(owner, context.episodeId);
  for (const row of rows) {
    const id = String(row.id);
    if (sourceMatches(store, owner, id, context, true)) return id;
  }
}

async function lastOutcome(access: Access, context: CompanionContext) {
  const { store } = access;
  const id = latestSession(store, context);
  if (!id || !context.care.some((a) => (a.outcomeId ?? a.lastId) === id)) return [];
  const db = store.profiles.connection();
  const row = findSource(db, context.profile.id, id);
  if (!row || row.kind !== 'care') return [];
  const result = await recallConfirmedOutcome(
    { ...access, db, profile: context.profile },
    id,
    row.revision,
    row.local_date,
  );
  return result ? [result] : [];
}

export async function recallHistory(access: Access, context: CompanionContext, question: string) {
  const kind = historyIntent(question);
  if (!kind) return;
  if (['paused', 'quiet', 'beyond-range'].includes(context.status)) return noMatch('paused');
  const { consent, memory } = access;
  const care = kind === 'care';
  const owner = context.profile.id;
  const grant = consent.grant('memory');
  let route: Evidence['route'] = grant
    ? 'memory'
    : consent.memoryUnavailable()
      ? 'unavailable'
      : 'history';
  const topic = terms(question).join(' ');
  let matches: MemoryCitation[] = [];
  if (grant) {
    try {
      const chronological =
        care &&
        /^(?:what (?:helped|worked)(?: me)?|what did I try) (?:the )?(?:last time|(?:in |during )?(?:my )?(?:last|most recent) (?:care )?session)[?.!]*$/i.test(
          question.trim(),
        );
      matches = chronological
        ? await lastOutcome(access, context)
        : await memory.recallMemories({
            profileId: owner,
            queryText: (care ? 'care outcomes and feedback' : 'past check-ins') + ' ' + topic,
            topK: 30,
            filterKind: care ? 'relief_outcome' : undefined,
          });
    } catch {
      route = 'unavailable';
      consent.report('pinecone', false);
    }
    if (consent.grant('memory') !== grant) throw changed();
  }
  return select(access, context, question, route, matches, care);
}

function changed() {
  return new HTTPError(
    409,
    'Your history or sharing changed. Check the current entry and ask again.',
  );
}
export function checkReference(
  access: Access,
  context: CompanionContext,
  answer: Reference | undefined,
) {
  const ref = answer?.evidence;
  if (!ref?.source_id) return;
  const { store, consent } = access;
  const id = ref.source_id;
  const owner = context.profile.id;
  const db = store.profiles.connection();
  const source = findSource(db, owner, id);
  if (
    !source ||
    source.revision !== ref.revision ||
    !sourceMatches(store, owner, id, context, true) ||
    (ref.route === 'memory' && !consent.canRecall(id, false, source.revision))
  )
    throw changed();
  if (source.kind === 'care') {
    if (answer?.match?.score === null && latestSession(store, context) !== id) throw changed();
    const session = store.sessions.get(id);
    if (
      !session ||
      db
        .prepare(
          `SELECT 1 FROM relief_sessions r JOIN entry_sources s ON r.id=s.source_id AND r.profile_id=s.profile_id
      WHERE r.profile_id=? AND r.activity_id=? AND s.episode_id IS ? AND s.removed_at IS NULL AND r.completed_at>? AND r.helped IS NOT NULL`,
        )
        .get(owner, session.activity_id, context.episodeId, session.completed_at)
    )
      throw changed();
  }
}
