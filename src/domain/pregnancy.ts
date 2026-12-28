import type { Profile } from '../storage/repositories.js';
import { addDays, daysBetween } from './dates.js';

export type Trimester = 1 | 2 | 3;
type Milestone = [size: string, bodyChanges: string, question: string];

const milestones: Milestone[] = [
  [
    'Dating begins',
    'The calendar starts from the first day of your last period.',
    'Which date should I use for tracking?',
  ],
  [
    'Before conception for many',
    'Ovulation timing varies from cycle to cycle.',
    'How should I account for irregular periods?',
  ],
  [
    'A tiny cluster of cells',
    'It can still be too early to notice changes.',
    'When would a test be useful?',
  ],
  ['A poppy seed', 'A missed period may be your first clue.', 'How do I arrange my first visit?'],
  [
    'A sesame seed',
    'You might notice tender breasts or a change in appetite.',
    'Which medicines should we review together?',
  ],
  ['A lentil', 'Certain smells may seem stronger than usual.', 'Who can I call about nausea?'],
  [
    'A blueberry',
    'Tiredness can show up earlier in the day.',
    'What would help me eat when I feel sick?',
  ],
  [
    'A raspberry',
    'Your usual clothes may feel snug from bloating.',
    'How will we confirm the estimated due date?',
  ],
  [
    'A cherry',
    'Food preferences can shift quickly.',
    'Which early screening options are available?',
  ],
  [
    'A strawberry',
    'Your energy may change from one day to the next.',
    'Which symptoms should prompt a call?',
  ],
  ['A fig', 'You might notice changes in your skin.', 'What will my next scan look for?'],
  ['A lime', 'Your waistline may be changing.', 'What do my first blood tests tell us?'],
  [
    'A small lemon',
    'Nausea may ease or linger a little longer.',
    'Which activities fit my health history?',
  ],
  ['A peach', 'A little more energy may return.', 'What should I expect over the next few weeks?'],
  ['An apple', 'Your gums may be more sensitive.', 'Should I arrange a dental visit?'],
  ['An avocado', 'Some people start noticing little flutters.', 'When might I notice movement?'],
  [
    'A pear',
    'You may find a different sleeping position more comfortable.',
    'What can I do about back discomfort?',
  ],
  [
    'A sweet potato',
    'You may feel flutters or little taps. Timing varies.',
    'What will the anatomy scan check?',
  ],
  [
    'A mango',
    'You might notice a darker line down your belly.',
    'What changes should I mention after my scan?',
  ],
  [
    'A banana',
    'Your growing bump can change how you balance.',
    'Could we go through the scan findings together?',
  ],
  [
    'A carrot',
    'You may begin to recognise familiar movements.',
    'Who should I call about changes in movement?',
  ],
  [
    'A papaya',
    'Your skin might feel tight as your belly grows.',
    'Which skin changes need attention?',
  ],
  [
    'A grapefruit',
    'You might want extra back support when sitting.',
    'Would a physiotherapy referral help?',
  ],
  [
    'An ear of corn',
    'Movement may be easier to recognise now.',
    'Do I need a glucose screening visit?',
  ],
  [
    'A cauliflower',
    'Reflux may make large meals uncomfortable.',
    'What can help if reflux interrupts my sleep?',
  ],
  [
    'A courgette',
    'A pillow between your knees may make rest easier.',
    'What is the plan for the next trimester?',
  ],
  [
    'A head of lettuce',
    'Long stretches of sitting may feel uncomfortable.',
    'Should we review my blood tests again?',
  ],
  [
    'An aubergine',
    'Side sleeping may need a little extra support.',
    'How can I reach the maternity unit at night?',
  ],
  [
    'A small squash',
    'You may notice a pattern to your baby’s movements.',
    'What should I include in a birth plan?',
  ],
  [
    'A small cabbage',
    'Finding a comfortable spot to sleep may take time.',
    'How should I prepare for labour?',
  ],
  [
    'A coconut',
    'You might need more breaks during errands.',
    'What are the signs of early labour?',
  ],
  [
    'A large squash',
    'Movement may feel different as the baby grows. Less movement needs an immediate call.',
    'What position is my baby in?',
  ],
  [
    'A pineapple',
    'Your back may appreciate more support.',
    'What can help with pelvic discomfort?',
  ],
  [
    'A cantaloupe',
    'Pressure on your bladder may interrupt sleep.',
    'What should I pack for the birth?',
  ],
  [
    'A honeydew melon',
    'Your usual walking pace might slow.',
    'What are my pain relief options in labour?',
  ],
  ['A large romaine lettuce', 'Your bump may sit lower.', 'What should I do if my waters break?'],
  [
    'A bunch of chard',
    'You may notice more pressure around your pelvis.',
    'How do I tell when to call the maternity unit?',
  ],
  [
    'A small pumpkin',
    'Getting comfortable can take more pillows.',
    'What should my support person know?',
  ],
  ['A small watermelon', 'Rest may come in shorter stretches.', 'What will our next check cover?'],
  [
    'A watermelon',
    'The due date is an estimate. Keep in touch with your team.',
    'What is our plan if labour has not started?',
  ],
  [
    'A full-term baby',
    'Waiting can feel tiring. Contact your maternity team today to review the plan.',
    'What monitoring or induction options do I have now?',
  ],
  [
    'A full-term baby',
    'Contact your maternity team now about your care plan.',
    'Where should I go for assessment today?',
  ],
];

const comfort = {
  1: 'Keep a drink close and try small sips at your own pace.',
  2: 'Try resting on your side with a pillow between your knees.',
  3: 'Build in short seated breaks and keep your feet supported.',
};

export const weeklyMaterial = { milestones, comfort };
export function calculatePregnancy(profile: Pick<Profile, 'lmp_date' | 'due_date'>, today: string) {
  const estimatedDueDate = profile.due_date ?? (profile.lmp_date && addDays(profile.lmp_date, 280));
  if (!estimatedDueDate) return null;
  const gestationalDays = 280 - daysBetween(today, estimatedDueDate);
  if (gestationalDays < 0) return null;
  const gestationalWeeks = Math.min(42, Math.floor(gestationalDays / 7));
  const trimester: Trimester = gestationalWeeks < 14 ? 1 : gestationalWeeks < 28 ? 2 : 3;
  const [size, bodyChanges, question] = milestones[Math.max(0, gestationalWeeks - 1)]!;
  return {
    gestationalDays,
    gestationalWeeks,
    remainderDays: gestationalDays % 7,
    trimester,
    estimatedDueDate,
    milestone: { size, bodyChanges, comfort: comfort[trimester], question },
  };
}
export type Pregnancy = NonNullable<ReturnType<typeof calculatePregnancy>>;
