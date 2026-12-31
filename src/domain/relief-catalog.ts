import type { ReliefSession } from '../storage/repositories.js';
import type { Phase } from './cycle.js';
import type { Trimester } from './pregnancy.js';

export interface Activity {
  id: string;
  title: string;
  category: 'Warmth' | 'Movement' | 'Breathing' | 'Rest' | 'Nourishment';
  durationMinutes: number;
  targetSymptoms: string[];
  targetPhases: Phase[];
  pregnancySafe: boolean;
  trimestersAllowed: Trimester[];
  steps: string[];
  gentleNote: string;
}

const cycleOnly = { pregnancySafe: false, trimestersAllowed: [] };
const allTrimesters: Pick<Activity, 'pregnancySafe' | 'trimestersAllowed'> = {
  pregnancySafe: true,
  trimestersAllowed: [1, 2, 3],
};

export const reliefCatalog: Activity[] = [
  {
    id: 'heat-wrap',
    title: 'A warm wrap for cramps',
    category: 'Warmth',
    durationMinutes: 10,
    targetSymptoms: ['cramps', 'lower_back_pain'],
    targetPhases: ['menstrual'],
    ...cycleOnly,
    steps: [
      'Wrap a warm water bottle in a soft towel.',
      'Set it lightly across your lower belly.',
      'Check your skin often and lift the wrap away when the timer ends.',
    ],
    gentleNote: 'Keep it comfortably warm. Never sleep with a heat source on your skin.',
  },
  {
    id: 'back-release',
    title: 'Lower-back release',
    category: 'Movement',
    durationMinutes: 5,
    targetSymptoms: ['lower_back_pain', 'cramps'],
    targetPhases: ['menstrual', 'luteal'],
    ...cycleOnly,
    steps: [
      'Lie on your back with both feet planted.',
      'Bring one knee gently toward your chest, holding behind the thigh.',
      'Release after a few breaths. Change sides when you’re ready.',
    ],
    gentleNote: 'Keep the stretch small. Stop if pain increases.',
  },
  {
    id: 'foot-soak',
    title: 'Warm foot soak',
    category: 'Warmth',
    durationMinutes: 8,
    targetSymptoms: ['fatigue', 'insomnia'],
    targetPhases: ['luteal'],
    ...allTrimesters,
    steps: [
      'Set a shallow bowl of lukewarm water beside a sturdy chair.',
      'Sit down before putting your feet in.',
      'Pat each foot dry before standing.',
    ],
    gentleNote: 'Skip this if you have broken skin or reduced feeling in your feet.',
  },
  {
    id: 'breathing-478',
    title: '4–7–8 breathing',
    category: 'Breathing',
    durationMinutes: 2,
    targetSymptoms: ['anxiety', 'insomnia', 'cramps'],
    targetPhases: ['luteal', 'menstrual'],
    ...cycleOnly,
    steps: [
      'Sit with your shoulders relaxed.',
      'If comfortable, breathe in for four counts, pause for seven and exhale for eight.',
      'Try up to four rounds, then breathe normally.',
    ],
    gentleNote: 'Never force a breath hold. Stop if you feel lightheaded.',
  },
  {
    id: 'tea-break',
    title: 'Ginger and chamomile break',
    category: 'Nourishment',
    durationMinutes: 5,
    targetSymptoms: ['bloating', 'fatigue'],
    targetPhases: ['menstrual', 'luteal'],
    ...cycleOnly,
    steps: [
      'Pick a familiar tea you tolerate, or plain water.',
      'Let it cool to a comfortable temperature.',
      'Set your phone down and take a few easy sips.',
    ],
    gentleNote: 'Choose water if you’re unsure about herbs, allergies or interactions.',
  },
  {
    id: 'side-rest',
    title: 'Side-lying hip release',
    category: 'Rest',
    durationMinutes: 5,
    targetSymptoms: ['lower_back_pain', 'fatigue', 'insomnia'],
    targetPhases: ['luteal'],
    ...allTrimesters,
    steps: [
      'Lie on your preferred side.',
      'Put a pillow between your knees and support your head.',
      'Let your hips soften into the cushion with each exhale.',
    ],
    gentleNote: 'Support your belly with a folded towel if that feels better.',
  },
  {
    id: 'cat-cow',
    title: 'Prenatal cat stretch',
    category: 'Movement',
    durationMinutes: 3,
    targetSymptoms: ['lower_back_pain'],
    targetPhases: [],
    ...allTrimesters,
    steps: [
      'Start on hands and knees with a level back.',
      'Breathe out as you gently round your back.',
      'Return to neutral as you breathe in. Repeat slowly if comfortable.',
    ],
    gentleNote: 'Avoid dipping your spine. Follow any activity limits from your care team.',
  },
  {
    id: 'feet-up',
    title: 'Feet up, shoulders soft',
    category: 'Rest',
    durationMinutes: 6,
    targetSymptoms: ['fatigue', 'swelling'],
    targetPhases: ['luteal'],
    ...allTrimesters,
    steps: [
      'Sit upright in a supportive chair.',
      'Rest your feet on a low stool.',
      'Let your shoulders drop and unclench your jaw.',
    ],
    gentleNote: 'Sudden or one-sided swelling needs urgent medical attention.',
  },
  {
    id: 'short-walk',
    title: 'A short, easy walk',
    category: 'Movement',
    durationMinutes: 10,
    targetSymptoms: ['bloating', 'brain_fog'],
    targetPhases: ['follicular', 'ovulatory'],
    ...allTrimesters,
    steps: [
      'Choose a flat path near home.',
      'Walk at a pace that lets you hold a conversation.',
      'Turn back early if you need a rest.',
    ],
    gentleNote: 'Only walk if your care team has cleared activity and you feel well.',
  },
  {
    id: 'quiet-room',
    title: 'A low-light pause',
    category: 'Rest',
    durationMinutes: 5,
    targetSymptoms: ['headache', 'brain_fog'],
    targetPhases: ['menstrual', 'luteal'],
    ...cycleOnly,
    steps: [
      'Dim the lights and silence alerts.',
      'Rest your eyes in a comfortable position.',
      'Recheck how your head feels before returning to a screen.',
    ],
    gentleNote: 'Get urgent help for sudden, severe or unusual head pain.',
  },
  {
    id: 'iron-snack',
    title: 'An iron-rich snack',
    category: 'Nourishment',
    durationMinutes: 5,
    targetSymptoms: ['fatigue', 'cravings'],
    targetPhases: ['menstrual', 'follicular'],
    ...allTrimesters,
    steps: [
      'Choose a familiar iron-rich food such as cooked lentils.',
      'Add washed fruit or peppers if you like.',
      'Sit comfortably and eat at your own pace.',
    ],
    gentleNote: 'Discuss flagged lab results with your clinician.',
  },
  {
    id: 'pelvic-release',
    title: 'Pelvic floor relaxation',
    category: 'Breathing',
    durationMinutes: 3,
    targetSymptoms: ['cramps', 'lower_back_pain'],
    targetPhases: ['menstrual'],
    ...cycleOnly,
    steps: [
      'Sit on a folded blanket with feet supported.',
      'Breathe gently into your ribs and release tension in your hips.',
      'Exhale without squeezing or bearing down.',
    ],
    gentleNote: 'Pause if the sensation is uncomfortable.',
  },
  {
    id: 'wind-down',
    title: 'Ease into the evening',
    category: 'Rest',
    durationMinutes: 7,
    targetSymptoms: ['insomnia', 'fatigue'],
    targetPhases: ['luteal'],
    ...allTrimesters,
    steps: [
      'Turn down the lights.',
      'Write down one thing that can wait until tomorrow.',
      'Settle on your side and let your breathing find its own pace.',
    ],
    gentleNote: 'Rest counts, even when sleep takes a while.',
  },
  {
    id: 'ginger-sips',
    title: 'Small sips for nausea',
    category: 'Nourishment',
    durationMinutes: 4,
    targetSymptoms: ['nausea'],
    targetPhases: ['menstrual'],
    ...allTrimesters,
    steps: [
      'Sit upright near fresh air.',
      'Try a tiny sip of water or a familiar food-grade ginger drink.',
      'If you use a wrist acupressure band, follow its instructions.',
    ],
    gentleNote: 'Call your care team promptly if you can’t keep fluids down.',
  },
  {
    id: 'slow-breath',
    title: 'One minute to breathe',
    category: 'Breathing',
    durationMinutes: 1,
    targetSymptoms: ['anxiety', 'insomnia', 'brain_fog'],
    targetPhases: ['ovulatory', 'luteal'],
    ...allTrimesters,
    steps: [
      'Find a supported seat and loosen your shoulders.',
      'Follow a comfortable inhale and a slightly longer exhale.',
      'Keep breathing without pauses.',
    ],
    gentleNote: 'Let the pace be yours. Stop if you feel dizzy.',
  },
];

type Context = (
  | { mode: 'cycle'; phase?: Phase; conservative?: boolean }
  | { mode: 'pregnancy'; trimester: Trimester | null }
) & {
  symptoms: string[];
  sessions: ReliefSession[];
};

export function recommendReliefActivities(context: Context) {
  const symptoms = new Set(context.symptoms);
  function score(activity: Activity) {
    const matches = activity.targetSymptoms.filter((symptom) => symptoms.has(symptom)).length;
    const relevant =
      context.mode === 'cycle'
        ? context.phase && activity.targetPhases.includes(context.phase)
        : (context.trimester === 1 && activity.id === 'ginger-sips') ||
          (context.trimester === 2 && activity.id === 'side-rest') ||
          (context.trimester === 3 && activity.id === 'feet-up');
    const completed = context.sessions
      .filter((s) => s.completed_at && s.activity_id === activity.id)
      .sort(
        (a, b) =>
          b.completed_at!.localeCompare(a.completed_at!) ||
          b.started_at.localeCompare(a.started_at),
      );
    const latest = completed[0];
    const rated = completed.find((s) => s.helped !== null);
    const feedback = rated?.helped;
    const rank = matches * 10 + (relevant ? 3 : 0) + (feedback === 1 ? 5 : 0);
    const basis = matches
      ? 'Matches a symptom you reported.'
      : relevant
        ? 'An option for your current tracking stage.'
        : 'An option in your current tracking settings.';
    const past =
      feedback === -1
        ? 'You reported this didn’t help, so it’s lower on the list.'
        : feedback === 1
          ? 'You reported this helped before. It may feel different today.'
          : feedback === 0
            ? 'You were unsure, so this rating hasn’t changed the order.'
            : '';
    const missing = latest?.helped === null ? 'Your latest session has no rating.' : '';
    return {
      rank,
      ratedAt: feedback === 1 ? (rated?.completed_at ?? '') : '',
      reason: [basis, missing, past].filter(Boolean).join(' '),
      feedback: feedback ?? null,
      outcomeId: rated?.id ?? null,
      lastId: latest?.id ?? null,
    };
  }
  return reliefCatalog
    .filter((activity) =>
      context.mode === 'pregnancy'
        ? activity.pregnancySafe &&
          (context.trimester
            ? activity.trimestersAllowed.includes(context.trimester)
            : activity.trimestersAllowed.length === 3 && activity.targetPhases.length > 0)
        : activity.targetPhases.length > 0 &&
          (!context.conservative ||
            (activity.pregnancySafe && activity.trimestersAllowed.length === 3)),
    )
    .map((activity) => ({ ...activity, ...score(activity) }))
    .sort((a, b) =>
      a.feedback === -1 && b.feedback !== -1
        ? 1
        : b.feedback === -1 && a.feedback !== -1
          ? -1
          : b.rank - a.rank || b.ratedAt.localeCompare(a.ratedAt),
    )
    .map(({ rank, ratedAt, ...activity }) => ({
      ...activity,
      canExtend: activity.category !== 'Warmth',
      alternative:
        activity.category === 'Movement'
          ? 'If movement is difficult, skip these steps and choose a rest activity.'
          : activity.category === 'Breathing'
            ? 'Skip the counts or breath holds and follow your natural rhythm.'
            : 'You can use just the timer and leave out any uncomfortable step.',
    }));
}
export type CareChoice = ReturnType<typeof recommendReliefActivities>[number];

export function mayRecommend(activity: CareChoice) {
  return activity.feedback !== -1;
}
