import { vaultQuestion } from '../agent/topic.js';
import type { Choice, Assistance } from '../storage/assistance.js';
import { modelRoute, selectionRequest, readSelection } from './model-format.js';
import { readServiceJson } from './response.js';
import type { CompanionContext } from '../agent/context.js';
import type { MemoryCitation } from './pinecone.js';
import type { Safety } from '../domain/safety.js';
import { requireSuccess, type SpritesConnectorClient } from './gateway.js';

const opening = {
  pain: 'I’m sorry it hurts. We can take this a few minutes at a time.',
  tired: 'It sounds like you’ve had a tiring day. Let’s keep this simple.',
  worried: 'I hear what’s weighing on you. We can put your questions into words.',
  listen: 'I’m here with you. You can tell me a little more, or we can pause here.',
  plan: 'Let’s look at what you’ve recorded and choose one small next step.',
  nausea: 'Feeling queasy can make even small things hard. Let’s go gently.',
};
type Prompt = {
  reference?: { text: string; id?: string };
  text: string;
  context: CompanionContext;
  memories: MemoryCitation[];
  safety: Safety;
  example?: boolean;
};

function offline({ text, context }: Prompt): Choice {
  const tone = /cramp|hurt|pain|aching|ache/i.test(text)
    ? 'pain'
    : /nause|queasy|sick/i.test(text)
      ? 'nausea'
      : /exhaust|tired|sleep|fatigue/i.test(text)
        ? 'tired'
        : /worr|anxious|scared/i.test(text)
          ? 'worried'
          : /listen|vent|lonely|sad/i.test(text)
            ? 'listen'
            : 'plan';
  const focus = vaultQuestion(text)
    ? 'records'
    : /period|phase|\bcycle\b|how far|due date|how many weeks|trimester/i.test(text)
      ? 'calendar'
      : /helped|last time|remember/i.test(text)
        ? 'history'
        : tone === 'listen'
          ? 'listen'
          : 'care';
  return { opening: tone, focus, activityId: context.suggestions[0]?.id ?? null };
}

function compose(choice: Choice, { context, memories, text, example, reference }: Prompt) {
  if (reference)
    return {
      usedMemory: reference.id,
      usedRecord: undefined,
      text: reference.text,
      activities: [],
    };
  const { cycle, pregnancy, profile } = context;
  const activity =
    context.care.find((a) => a.id === choice.activityId && a.feedback !== -1) ??
    context.suggestions[0];
  const suggestion = activity
    ? activity.id === 'heat-wrap'
      ? `Would you like to try a warm wrap for ${activity.durationMinutes} minutes?`
      : `Would you like to try ${activity.title.toLowerCase()}?`
    : '';
  const calendar = pregnancy
    ? `You’re at week ${pregnancy.gestationalWeeks}, day ${pregnancy.remainderDays}, with an estimated due date of ${pregnancy.estimatedDueDate}. ${pregnancy.milestone?.comfort ?? ''}`
    : profile.mode === 'cycle' && cycle
      ? `You’re on day ${cycle.cycleDay} of an estimated ${cycle.cycleLength}-day cycle. ${cycle.daysOverdue ? cycle.guidance : 'Your next period is estimated for ' + cycle.nextPeriodDate + '.'}`
      : (context.trackingPrompt ?? 'Let’s add your dates in Vault so I can work that out.');
  const previous = memories.find((m) => m.kind === 'relief_outcome' && m.score > 0);
  const session = context.recentSessions.find((s) => s.id === previous?.id && s.helped === 1);
  const familiar =
    session &&
    context.care.find(
      (a) => a.id === session.activity_id && a.feedback === 1 && a.outcomeId === session.id,
    );
  const history =
    familiar && session.pain_before !== null && session.pain_after !== null
      ? `Your pain score went from ${session.pain_before} to ${session.pain_after} out of 10 after ${familiar.title.toLowerCase()}.`
      : '';
  const forCare = choice.focus === 'history' || choice.focus === 'care';
  const entry =
    forCare && !history
      ? memories.find((m) => m.kind === 'symptom_episode' || m.kind === 'pregnancy_note')
      : undefined;
  const observed = entry
    ? 'You made a check-in on ' + entry.recordedDate + '. Would comparing it with today help?'
    : '';
  const appointment = pregnancy && /next visit|appointment/i.test(text);
  const findings = context.records.flatMap((record) =>
    record.biomarkers_json.map((value) => ({ record, value })),
  );
  const selected =
    choice.focus === 'records' && !appointment
      ? (findings.find((f) => f.value.flag === 'low' || f.value.flag === 'high') ?? findings[0])
      : undefined;
  const reviewed = selected?.value;
  const records =
    appointment && pregnancy?.milestone
      ? 'One question you could bring to your visit is “' +
        pregnancy.milestone.question +
        '” You can prepare a visit brief in Vault.'
      : reviewed
        ? 'Your reviewed report includes ' +
          reviewed.name.toLowerCase() +
          (reviewed.flag === 'info' ? '' : ' marked ' + reviewed.flag) +
          '. We can add a question about it to your visit brief.'
        : 'You can review your records and prepare a visit brief in Vault.';
  const exampleReport =
    globalThis.__HERSPACE_DEV__ && example && forCare && history ? context.records[0] : undefined;
  const body =
    choice.focus === 'calendar'
      ? calendar
      : choice.focus === 'records'
        ? records
        : choice.focus === 'listen'
          ? ''
          : [
              history,
              observed,
              suggestion,
              exampleReport
                ? 'For a visit, you can bring your report from ' + exampleReport.recorded_date + '.'
                : '',
            ]
              .filter(Boolean)
              .join(' ');
  const used = forCare && history ? previous : entry;
  return {
    usedMemory: used?.id,
    usedRecord: (selected?.record ?? exampleReport)?.id,
    text: [opening[choice.opening], body].filter(Boolean).join(' '),
    activities:
      choice.focus === 'listen' ||
      choice.focus === 'calendar' ||
      choice.focus === 'records' ||
      !activity
        ? []
        : [...new Set([activity, ...context.suggestions])].slice(0, 2),
  };
}

function options({ context, reference, text, safety }: Prompt) {
  const focuses: Choice['focus'][] = [];
  const openings: Choice['opening'][] = ['plan', 'listen'];
  if (/cramp|hurt|pain|aching|ache/i.test(text)) openings.push('pain');
  if (/nause|queasy|sick/i.test(text)) openings.push('nausea');
  if (/exhaust|tired|sleep|fatigue/i.test(text)) openings.push('tired');
  if (/worr|anxious|scared|concern|overwhelm/i.test(text)) openings.push('worried');
  if (reference) focuses.push('history');
  else if (vaultQuestion(text)) focuses.push('records');
  else if (
    /\b(?:period|cycle|calendar|phase|ovulation|trimester|due date|how (?:far|many weeks))\b/i.test(
      text,
    )
  )
    focuses.push('calendar');
  else {
    focuses.push('listen');
    if (
      safety.level === 'normal' &&
      context.suggestions.length &&
      !/\b(?:just listen|no advice|no suggestions|no activities)\b/i.test(text)
    )
      focuses.push('care');
  }
  const activities = focuses.includes('care') ? context.care.filter((a) => a.feedback !== -1) : [];
  return { openings, focuses, activities };
}

function prompt(input: Prompt, allowed: ReturnType<typeof options>) {
  const { context, memories, safety, text } = input;
  const current = allowed.focuses.includes('calendar') || allowed.focuses.includes('care');
  return JSON.stringify({
    message: text,
    current: !current
      ? undefined
      : context.pregnancy
        ? { week: context.pregnancy.gestationalWeeks, trimester: context.pregnancy.trimester }
        : context.cycle
          ? { phase: context.cycle.phase, day: context.cycle.cycleDay }
          : undefined,
    today:
      current && context.todayLog
        ? {
            mood: context.todayLog.mood,
            energy: context.todayLog.energy_level,
            pain: context.todayLog.pain_level,
            symptoms: context.todayLog.symptoms_json,
          }
        : undefined,
    memories: memories.slice(0, 1).map((m) => ({ kind: m.kind, summary: m.snippet })),
    labs: context.records.flatMap((r) => r.biomarkers_json).slice(0, 8),
    allowedOpenings: allowed.openings,
    allowedFocus: allowed.focuses,
    allowedActivities: allowed.activities.map((a) => ({
      id: a.id,
      title: a.title,
      symptoms: a.targetSymptoms,
    })),
    safety: safety.level,
  });
}

function vetted(choice: Choice, allowed: ReturnType<typeof options>) {
  return (
    allowed.openings.includes(choice.opening) &&
    allowed.focuses.includes(choice.focus) &&
    (choice.focus === 'care'
      ? allowed.activities.some((a) => a.id === choice.activityId)
      : choice.activityId === null)
  );
}

export class CompanionModel {
  constructor(private gateway: SpritesConnectorClient) {}
  local(input: Prompt, reason: Exclude<Assistance['kind'], 'assisted'> = 'off') {
    const choice = offline(input);
    const allowed = options(input);
    if (!(globalThis.__HERSPACE_DEV__ && this.gateway.preview)) {
      if (!allowed.focuses.includes(choice.focus)) choice.focus = allowed.focuses[0] ?? 'listen';
      if (choice.focus !== 'care') choice.activityId = null;
    }
    const assistance: Assistance = { kind: reason };
    return { ...compose(choice, input), assistance, proof: undefined };
  }
  async reply(input: Prompt) {
    const { consent, config } = this.gateway;
    if (consent && !consent.allows('model'))
      return this.local(input, consent.modelUnavailable() ? 'unavailable' : 'off');
    if (
      input.safety.level === 'urgent' ||
      (input.safety.level === 'caution' && !input.context.records.length)
    )
      return this.local(input, 'blocked');
    const preview = globalThis.__HERSPACE_DEV__ && this.gateway.preview;
    const route =
      modelRoute(config) ??
      (preview
        ? {
            provider: config.HERSPACE_LLM_PROVIDER,
            model: config.HERSPACE_LLM_MODEL ?? 'preview',
            downstream: null,
          }
        : undefined);
    if (!route) return this.local(input, 'blocked');
    const allowed = options(input);
    const request = selectionRequest(route, prompt(input, allowed));
    const grant = consent?.grant('model');
    const current = () => {
      if (preview) return;
      const selected = modelRoute(config);
      if (
        !selected ||
        selected.model !== route.model ||
        selected.provider !== route.provider ||
        selected.downstream !== route.downstream ||
        consent?.grant('model') !== grant
      )
        throw new Error('Model approval changed.');
    };
    let reason: 'unavailable' | 'invalid' = 'unavailable';
    try {
      const response = requireSuccess(
        'llm',
        await this.gateway.request({
          provider: 'llm',
          method: 'POST',
          path: request.path,
          headers: request.headers,
          body: JSON.stringify(request.body),
          timeoutMs: 15000,
          beforeSend: current,
          ...(globalThis.__HERSPACE_DEV__ ? { preview: () => Response.json(offline(input)) } : {}),
        }),
      );
      reason = 'invalid';
      const json = await readServiceJson(response, 65536);
      if (preview) return this.local(input, 'preview');
      current();
      if (response.status !== 200) throw new Error('Incomplete selection.');
      const { choice, proof } = readSelection(route, json);
      if (!vetted(choice, allowed)) throw new Error('Unsuitable selection.');
      const result = compose(choice, input);
      if (input.reference) result.text = opening[choice.opening] + ' ' + result.text;
      const assistance: Assistance = { kind: 'assisted', ...route, selection: choice };
      return { ...result, assistance, proof };
    } catch {
      if (consent?.grant('model') !== grant) return this.local(input, 'blocked');
      consent?.report('llm', false);
      return this.local(input, reason);
    }
  }
}
