import { modelUsage } from '../personal/meters.js';
import { vaultQuestion } from '../agent/topic.js';
import type { Choice, Assistance } from '../storage/assistance.js';
import { modelRoute, selectionRequest, readSelection } from './model-format.js';
import { readServiceJson } from './response.js';
import type { CompanionContext } from '../agent/context.js';
import type { MemoryCitation } from './pinecone.js';
import { cautionAdvice, safeSentences, type Safety } from '../domain/safety.js';
import { requireSuccess, type SpritesConnectorClient } from './gateway.js';

const previousOpenings = {
  pain: 'I’m sorry it hurts. We can take this a few minutes at a time.',
  tired: 'It sounds like you’ve had a tiring day. Let’s keep this simple.',
  worried: 'I hear what’s weighing on you. We can put your questions into words.',
  listen: 'I’m here with you. You can tell me a little more, or we can pause here.',
  plan: 'Let’s look at what you’ve recorded and choose one small next step.',
  nausea: 'Feeling queasy can make even small things hard. Let’s go gently.',
};
const opening = {
  pain: 'I’m sorry it hurts.',
  tired: 'Let’s take it slowly.',
  worried: 'I hear what’s weighing on you.',
  listen: 'I’m here with you.',
  plan: 'What would help right now?',
  nausea: 'Let’s go gently.',
};
type Prompt = {
  reference?: { text: string; dateFirst?: string; id?: string };
  text: string;
  context: CompanionContext;
  memories: MemoryCitation[];
  safety: Safety;
  example?: boolean;
};

function calendarTopic(text: string) {
  if (
    /\b(?:(?:could|can|might|would) i (?:still )?be (?:getting )?pregnant|am i (?:still )?pregnant|(?:whether|if|mean) i(?:['’]m| am) (?:not )?pregnant|(?:confirm|rule out) (?:a )?pregnancy|pregnancy test)\b/i.test(
      text,
    )
  )
    return 'status';
  if (/\b(?:trimester|due date|how (?:far|many weeks)|weeks? (?:along|pregnant))\b/i.test(text))
    return 'gestation';
  if (/\b(?:fertile|fertility|ovulat(?:e|es|ing|ed|ion|ory))\b/i.test(text)) return 'fertility';
  if (/\b(?:periods?|cycle|phase|menstruat(?:ion|e|ing))\b/i.test(text)) return 'cycle';
  if (/\bcalendar\b/i.test(text)) return 'calendar';
}

function calendarDetails(
  { cycle, pregnancy, trackingPrompt, cycleEnabled }: CompanionContext,
  text: string,
) {
  const topic = calendarTopic(text);
  if (topic === 'status')
    return {
      answer:
        'I can’t tell whether you’re pregnant from dates or symptoms. A healthcare professional can help you check.',
    };
  if (topic === 'cycle' || topic === 'fertility') {
    if (!cycleEnabled)
      return {
        answer:
          'Period and fertility estimates are paused. You can still review past entries in History.',
      };
    if (!cycle)
      return {
        answer:
          'I need a recorded period start to estimate your dates. You can log one in the calendar when you know it.',
      };
    if (topic === 'fertility') {
      const { start, end } = cycle.fertileWindow;
      const uncertainty = cycle.evidence.varies
        ? ' Your recorded cycle lengths vary, so these dates are less certain.'
        : '';
      return {
        answer:
          'The estimated fertile window for this cycle is ' +
          start +
          ' to ' +
          end +
          '.' +
          uncertainty +
          ' Calendar estimates can’t confirm ovulation or prevent pregnancy.',
      };
    }
  }
  if (pregnancy)
    return {
      current: { week: pregnancy.gestationalWeeks, trimester: pregnancy.trimester },
      answer: (
        'Your dates put you at about week ' +
        pregnancy.gestationalWeeks +
        ', day ' +
        pregnancy.remainderDays +
        ', with an estimated due date of ' +
        pregnancy.estimatedDueDate +
        '. ' +
        (pregnancy.milestone?.comfort ?? '')
      ).trimEnd(),
    };
  if (topic === 'gestation')
    return { answer: trackingPrompt ?? 'There’s no current pregnancy date to estimate from.' };
  if (cycleEnabled && cycle)
    return {
      current: { phase: cycle.phase, day: cycle.cycleDay },
      answer:
        'You’re on day ' +
        cycle.cycleDay +
        ' of an estimated ' +
        cycle.cycleLength +
        '-day cycle. ' +
        (cycle.daysOverdue
          ? cycle.guidance
          : 'Your next period is estimated for ' + cycle.nextPeriodDate + '.'),
    };
  return { answer: trackingPrompt ?? 'Let’s add your dates in Vault so I can work that out.' };
}

// Calendar answers use a finite set of approved openings. Recompose with today's facts
// so corrections and day changes also cover answers saved before version tracking.
export function calendarAnswerCurrent(
  context: CompanionContext,
  text: string,
  reply: string,
  level: Safety['level'],
) {
  if (level === 'urgent' || vaultQuestion(text) || !calendarTopic(text)) return true;
  const { answer } = calendarDetails(context, text);
  return ['', ...Object.values(previousOpenings)].some((intro) => {
    const body = safeSentences(intro ? intro + ' ' + answer : answer);
    return reply === (level === 'caution' ? body + ' ' + cautionAdvice : body);
  });
}

function introduction(text: string) {
  return /^(?:(?:hello|hi|hey)(?: there| homegirl)?|who are you|what(?:['’]s| is) your name)[\s.!?]*$/i.test(
    text.trim(),
  );
}

function wantsListening(text: string) {
  return /\b(?:just listen|please listen|quiet moment to talk|(?:just |only )?(?:want|need) to (?:talk|vent)|no advice|no suggestions|no activities)\b/i.test(
    text,
  );
}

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
    : calendarTopic(text)
      ? 'calendar'
      : /helped|last time|remember/i.test(text)
        ? 'history'
        : tone === 'listen' || wantsListening(text)
          ? 'listen'
          : 'care';
  if (focus === 'listen') return { opening: 'listen', focus, activityId: null };
  return { opening: tone, focus, activityId: context.suggestions[0]?.id ?? null };
}

function compose(choice: Choice, { context, memories, text, example, reference, safety }: Prompt) {
  if (reference)
    return {
      usedMemory: reference.id,
      usedRecord: undefined,
      text: reference.text,
      activities: [],
    };
  if (safety.level === 'normal' && introduction(text))
    return {
      usedMemory: undefined,
      usedRecord: undefined,
      text: 'I’m Homegirl. What’s on your mind?',
      activities: [],
    };
  const { pregnancy } = context;
  const activity =
    context.care.find((a) => a.id === choice.activityId && a.feedback !== -1) ??
    context.suggestions[0];
  const suggestion = activity
    ? activity.id === 'heat-wrap'
      ? `Try a warm wrap for ${activity.durationMinutes} minutes?`
      : `Try ${activity.title.toLowerCase()}?`
    : '';
  const previous = memories.find(
    (m) => m.kind === 'relief_outcome' && m.score !== null && m.score > 0,
  );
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
  const observed = entry ? 'You checked in on ' + entry.recordedDate + '.' : '';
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
      ? 'You could ask “' + pregnancy.milestone.question + '”'
      : reviewed
        ? 'Your reviewed report includes ' +
          reviewed.name.toLowerCase() +
          (reviewed.flag === 'info' ? '' : ' marked ' + reviewed.flag) +
          '. Add a question to your visit brief?'
        : 'Open Vault to review your records or prepare a visit brief.';
  const exampleReport =
    globalThis.__HERSPACE_DEV__ && example && forCare && history ? context.records[0] : undefined;
  const body =
    choice.focus === 'calendar'
      ? calendarDetails(context, text).answer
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
    text: !body
      ? opening[choice.opening]
      : !forCare || choice.opening === 'plan' || history || observed
        ? body
        : opening[choice.opening] + ' ' + body,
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
  let openings: Choice['opening'][] = ['plan', 'listen'];
  if (/cramp|hurt|pain|aching|ache/i.test(text)) openings.push('pain');
  if (/nause|queasy|sick/i.test(text)) openings.push('nausea');
  if (/exhaust|tired|sleep|fatigue/i.test(text)) openings.push('tired');
  if (/worr|anxious|scared|concern|overwhelm/i.test(text)) openings.push('worried');
  if (reference) focuses.push('history');
  else if (vaultQuestion(text)) focuses.push('records');
  else if (calendarTopic(text)) focuses.push('calendar');
  else {
    focuses.push('listen');
    if (wantsListening(text) || introduction(text)) openings = ['listen'];
    else if (safety.level === 'normal' && context.suggestions.length) focuses.push('care');
  }
  const activities = focuses.includes('care') ? context.care.filter((a) => a.feedback !== -1) : [];
  return { openings, focuses, activities };
}

function prompt(input: Prompt, allowed: ReturnType<typeof options>, compact: boolean) {
  const { context, memories, safety, text } = input;
  const calendar = allowed.focuses.includes('calendar');
  const care = allowed.focuses.includes('care');
  const facts = {
    current: calendar || care ? calendarDetails(context, calendar ? text : '').current : undefined,
    today:
      care && context.todayLog
        ? {
            mood: context.todayLog.mood,
            energy: context.todayLog.energy_level,
            pain: context.todayLog.pain_level,
            symptoms: context.todayLog.symptoms_json,
          }
        : undefined,
  };
  const history = memories.slice(0, 1).map((m) => ({ kind: m.kind, summary: m.snippet }));
  const labs = context.records.flatMap((r) => r.biomarkers_json).slice(0, 8);
  const onlyListening = allowed.focuses.length === 1 && allowed.focuses[0] === 'listen';
  if (compact)
    return JSON.stringify({
      text,
      allowed: {
        openings: allowed.openings,
        focus: allowed.focuses,
        activities: allowed.activities.map((a) => a.id),
      },
      ...facts,
      memories: !onlyListening && history.length ? history : undefined,
      labs: !onlyListening && labs.length ? labs : undefined,
      safety: safety.level === 'normal' ? undefined : safety.level,
    });
  return JSON.stringify({
    message: text,
    ...facts,
    memories: onlyListening ? [] : history,
    labs: onlyListening ? [] : labs,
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
    const request = selectionRequest(
      route,
      prompt(input, allowed, route.provider === 'google-gemini'),
    );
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
      modelUsage(response, json);
      if (preview) return this.local(input, 'preview');
      current();
      if (response.status !== 200) throw new Error('Incomplete selection.');
      const { choice, proof } = readSelection(route, json);
      if (!vetted(choice, allowed)) throw new Error('Unsuitable selection.');
      const result = compose(choice, input);
      if (choice.opening === 'plan' && input.reference?.dateFirst)
        result.text = input.reference.dateFirst;
      const assistance: Assistance = { kind: 'assisted', ...route, selection: choice };
      return { ...result, assistance, proof };
    } catch {
      if (consent?.grant('model') !== grant) return this.local(input, 'blocked');
      consent?.report('llm', false);
      return this.local(input, reason);
    }
  }
}
