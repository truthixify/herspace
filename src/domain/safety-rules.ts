import type { Biomarker, Profile } from '../storage/repositories.js';

export const safetyVersion = '2026-12-28.2';
export const urgentHelp =
  'Call local emergency services now if you’re in danger or have severe symptoms. For urgent pregnancy concerns or warning signs in the year after birth, contact your OB-GYN or maternity team immediately. If you can’t reach them, seek emergency care now.';
export const unassessedHelp = 'This report could not be assessed. ' + urgentHelp;

export const guidanceKeys = [
  'general',
  'unassessed',
  'maternity',
  'emergency',
  'maternalEmergency',
  'crisis',
] as const;
export const guidance: Record<(typeof guidanceKeys)[number], string> = {
  general: urgentHelp,
  unassessed: unassessedHelp,
  maternity:
    'Contact your OB-GYN or maternity unit immediately. For severe symptoms, or if you cannot reach them, call local emergency services now.',
  emergency:
    'Seek emergency care now. Call local emergency services or go to the nearest emergency department.',
  maternalEmergency:
    'Call local emergency services now. Tell them about the pregnancy or recent birth. If you can, also contact your OB-GYN or maternity unit immediately.',
  crisis:
    'Contact local emergency services now. If you can, stay with someone you trust and move away from anything you could use to hurt yourself or someone else.',
};
export type Guidance = keyof typeof guidance;
const priority: Record<Guidance, number> = {
  general: 0,
  unassessed: 1,
  maternity: 2,
  emergency: 3,
  maternalEmergency: 4,
  crisis: 5,
};
export function strongerGuidance(first: Guidance, second: Guidance) {
  return priority[second] > priority[first] ? second : first;
}

export interface SafetyInput {
  currentOrRecentPregnancy?: boolean;
  minimumLevel?: Safety['level'];
  mode: Profile['mode'];
  text?: string;
  symptoms?: string[];
  painLevel?: number | null;
  biomarkers?: Biomarker[];
}
export interface Safety {
  rulesVersion: string;
  level: 'normal' | 'caution' | 'urgent';
  reasons: string[];
  guidance?: Guidance;
  bannerTitle?: string;
  bannerBody?: string;
  actionAdvice: string[];
  addToVisitBrief: boolean;
}

const danger = {
  crisis:
    /\b(suicid\w*|self harm\w*|kill(ing)? myself|end (my life|it all)|hurt(ing)? myself|harm(ing)? myself|want to die|don'?t want to (live|be alive)|better off dead|cut myself|take my own life|(hurt|harm|kill)(ing)? (my|the) baby)\b/,
  faint:
    /\b(faint(ed|ing)?|pass(ed|ing)? out|black(ed|ing)? out|lost consciousness|loss of consciousness|about to collapse)\b/,
  chest:
    /\b(chest (pain|pressure|tightness|hurts?|ache|feels tight)|(pain|pressure|tightness|aching) (in|across) (my |the )?chest|crushing chest)\b/,
  breathing:
    /\b(short(ness)? of breath|breathless\w*|trouble breathing|difficulty breathing|hard to breathe|(can'?t|cannot|can not|unable to) (breathe|catch my breath)|struggling (to breathe|for breath)|trouble catching my breath|difficulty in breathing)\b/,
  severity:
    /\b(severe\w*|extreme\w*|sudden\w*|intense\w*|unbearable|excruciating|incapacitating|agonizing|worst|terrible|can'?t stand|doubled over)\b/,
  pain: /\b(pains?|cramp\w*|ache\w*|hurts?|hurting)\b/,
  abdomen:
    /\b(pelvi[sc]|abdominal|abdomen|belly|stomach|tummy|lower side|one sided|one side|left side|right side)\b/,
  bleeding: /\b(bleed\w*|blood|spotting|blood clots)\b/,
  soaking: /\b(soak\w*|saturat\w*|bleed\w* through|chang\w*|fill\w*|going through)\b/,
  hourly:
    /\b(hourly|every (an? |one |1 |half (an? )?)?(hour|hr)|per (hour|hr)|an hour|in (an? |one |1 )?(hour|hr)|every (15|20|30|45|60) (min\w*)|two hours|2 hours)\b/,
  movement:
    /\b((decreas\w*|reduc\w*|fewer|less|no|stopped|slower|low|absent|change\w* in|changed|different|barely any) (the |my )?(baby'?s? |fo?etal )?(mov\w*|kick\w*)|(baby|kicks?|movement\w*|fetus).{0,45}(not mov\w*|less|fewer|decreas\w*|reduc\w*|stop\w*|slowed|changed|different|hardly|barely|isn'?t (moving|kicking)|hasn'?t (moved|kicked)|not kick\w*)|(haven'?t|have not|cannot|can'?t|don'?t|not|barely) (felt|feel).{0,28}(kick\w*|mov\w*|baby))\b/,
  fluid:
    /\b((water(s)?|fluid|liquid) (has |is |are )?(break\w*|broke\w*|leak\w*|gush\w*|trickl\w*)|(leak\w*|gush\w*|trickl\w*) (of )?(amniotic |clear |vaginal )?(fluid|liquid|water))\b/,
  vision:
    /\b(blurr\w* (vision|sight)|vision (is )?(blurr\w*|changes?|loss|spots?|fuzzy)|(see|seeing) (spots|flashes|stars)|flashing lights|visual (disturbances?|changes?)|changes? (in|to) (my |the )?(sight|vision)|seeing double|vision (has )?changed|double vision|spots in my vision)\b/,
  swelling:
    /\b(face|facial|hands?|fingers?|eyes?)\b.{0,30}\b(swell\w*|swoll\w*|puff\w*)\b|\b(swell\w*|swoll\w*|puff\w*)\b.{0,30}\b(face|facial|hands?|fingers?|eyes?)\b/,
};

function fever(text: string) {
  if (/\b(high fever|feverish|fever)\b/.test(text)) return true;
  for (const match of text.matchAll(
    /\b(\d{2,3}(?:[.,]\d+)?)\s*(?:°\s*|degrees?\s*)?(c(?:elsius)?|f(?:ahrenheit)?)\b/g,
  )) {
    const temperature = Number(match[1]!.replace(',', '.'));
    if (temperature >= (match[2]!.startsWith('c') ? 38 : 100.4)) return true;
  }
  return false;
}

export function higherSafety(local: Safety, remote: Safety): Safety {
  const rank = { normal: 0, caution: 1, urgent: 2 };
  if (local.level === 'urgent' && remote.level === 'urgent')
    return priority[remote.guidance ?? 'general'] > priority[local.guidance ?? 'general']
      ? remote
      : local;
  return rank[remote.level] > rank[local.level] ? remote : local;
}

export function urgentAssessment(action: Guidance, reasons: string[] = []): Safety {
  return {
    rulesVersion: safetyVersion,
    level: 'urgent',
    guidance: action,
    reasons,
    bannerTitle: 'Please get urgent help now',
    bannerBody: guidance[action],
    actionAdvice: [guidance[action]],
    addToVisitBrief: false,
  };
}
export function evaluateClinicalSafety(input: SafetyInput): Safety {
  try {
    return assess(input);
  } catch {
    return urgentAssessment('unassessed', ['Assessment unavailable']);
  }
}
function assess(input: SafetyInput): Safety {
  const denied = String.raw`(?:chest (?:pain|pressure|tightness)|shortness of breath|(?:trouble|difficulty) breathing|(?:vaginal |heavy )?bleeding|spotting|fainting|fever|(?:severe |persistent )?headaches?|(?:vision|visual) changes|fluid leakage|blurry vision|changes? in (?:my |the )?(?:fetal |baby'?s? )?movements?|reduced fetal movement|(?:thoughts of (?:self harm|(?:hurting|harming|killing) (?:myself|my baby|the baby))|suicidal thoughts)|loss of consciousness)`;
  const negative = new RegExp(
    "\\b(?:no|without|denies|(?:do not|don't|didn't|did not) have|(?:am |was )?not (?:having|experiencing)) (?:a |any )?" +
      denied +
      '(?: (?:or|and) ' +
      denied +
      ')*\\b',
    'g',
  );
  const text = [input.text ?? '', ...(input.symptoms ?? [])]
    .map((part) =>
      part
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[’‘]/g, "'")
        .replace(/[_‐‑–—-]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(negative, ' ')
        .replace(/\b(?:have not|haven'?t|did not|didn'?t) (?:lost|lose) consciousness\b/g, ' ')
        .replace(/\b(?:not|isn'?t|haven'?t been) (?:bleeding|spotting|suicidal|pregnant)\b/g, '')
        .replace(/\b(?:do not|don'?t) want to (?:kill|harm|hurt) myself\b/g, ''),
    )
    .join(' ');
  const urgent: string[] = [];
  const caution: string[] = [];
  const pregnancy =
    input.mode === 'pregnancy' ||
    input.currentOrRecentPregnancy ||
    /\b(postpartum|post partum|postnatal|gave birth|had (a |my |the )?baby|after (giving )?birth|since delivery|recent(?:ly)? (?:birth|delivered|delivery)|(?:i|just) delivered (?:\w+ )?(?:days?|weeks?|months?) ago|pregnant|in my (first|second|third) trimester|weeks? along)\b/.test(
      text,
    );
  const painLevel = Math.max(
    input.painLevel ?? 0,
    ...Array.from(text.matchAll(/\b(10|[0-9])\s*(?:\/|out of)\s*10\b/g), (m) => Number(m[1])),
  );
  const pain = danger.pain.test(text) || painLevel > 0;
  const severe = danger.severity.test(text) || painLevel >= 8;
  const bleeding = danger.bleeding.test(text);
  const crisis = danger.crisis.test(text);
  if (crisis) urgent.push('Immediate personal safety concern');
  if (danger.faint.test(text)) urgent.push('Fainting or loss of consciousness');
  if (danger.chest.test(text) || danger.breathing.test(text))
    urgent.push('Chest or breathing symptoms');
  if (
    (danger.soaking.test(text) &&
      /\b(pads?|tampons?)\b/.test(text) &&
      (danger.hourly.test(text) ||
        /\b(quickly|rapidly|soak\w* (?:right )?through|in half an hour|flooding|in \d+ minutes?)\b/.test(
          text,
        ))) ||
    /\b((heavy|severe|uncontrolled|excessive) (vaginal )?bleeding|bleeding (very )?(heavily|a lot)|heavy flow)\b/.test(
      text,
    )
  )
    urgent.push('Heavy bleeding');
  if (severe && pain && danger.abdomen.test(text))
    urgent.push('Severe or sudden abdominal or pelvic pain');
  if (fever(text) && severe && /cramp/.test(text)) urgent.push('Fever with severe cramps');
  const emergency = urgent.length > 0;
  if (danger.movement.test(text) && (pregnancy || /baby|fetal|foetal|kicks?/.test(text)))
    urgent.push('Change in fetal movement');
  if (pregnancy) {
    if (
      bleeding &&
      (pain || /bleed|spotting|clots|vaginal blood|blood (when|on|in my underwear)/.test(text))
    )
      urgent.push('Bleeding during pregnancy');
    if (danger.fluid.test(text)) urgent.push('Possible fluid leakage');
    if (fever(text)) urgent.push('Fever during pregnancy');
    if (
      danger.vision.test(text) ||
      danger.swelling.test(text) ||
      (/head ?ache/.test(text) &&
        (severe ||
          /persistent|swelling|won'?t (go away|stop)|doesn'?t go away|will not go away|not going away|getting worse|will not stop/.test(
            text,
          )))
    )
      urgent.push('Headache, vision or swelling warning sign');
    if (
      /\b(can'?t|cannot|unable to|couldn'?t) keep (any )?(food or )?((water|fluids?|liquids?|anything|water or (other )?fluids?) down|down (any )?(water|fluids?|liquids?|anything))\b/.test(
        text,
      )
    )
      urgent.push('Unable to keep fluids down');
    if (pain && /\b(one sided|one side|left side|right side)\b/.test(text))
      urgent.push('One-sided pain during pregnancy');
  }
  if (!urgent.length && input.minimumLevel === 'urgent')
    urgent.push('Urgent sign reported on this device');
  if (urgent.length) {
    const action = crisis
      ? 'crisis'
      : pregnancy
        ? emergency
          ? 'maternalEmergency'
          : 'maternity'
        : 'emergency';
    return urgentAssessment(action, urgent);
  }
  if (painLevel >= 8 || (/persistent|ongoing|recurring/.test(text) && pain && severe))
    caution.push('High or persistent pain');
  if (/\b(dizz\w*|lightheaded\w*)\b/.test(text)) caution.push('Dizziness');
  if (/\b(missed|late|no) (my |a )?period\b|period is late/.test(text) && /positive/.test(text))
    caution.push('Missed period and positive test');
  if (
    /\b(low (ferritin|h[ae]emoglobin|hemoglobin|iron)|(?:high|elevated) tsh|(?:ferritin|hemoglobin|haemoglobin) (?:is )?low|tsh (?:is )?(?:high|elevated))\b/.test(
      text,
    ) ||
    input.biomarkers?.some((b) => b.flag === 'low' || b.flag === 'high')
  )
    caution.push('Flagged lab result');
  if (!caution.length && input.minimumLevel === 'caution')
    caution.push('Follow-up suggested on this device');
  if (caution.length)
    return {
      rulesVersion: safetyVersion,
      level: 'caution',
      reasons: caution,
      actionAdvice: [
        'Please discuss this with your clinician. I can include it in your next visit brief.',
      ],
      addToVisitBrief: true,
    };
  return {
    rulesVersion: safetyVersion,
    level: 'normal',
    reasons: [],
    actionAdvice: [],
    addToVisitBrief: false,
  };
}
