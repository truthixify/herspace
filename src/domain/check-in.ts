import { z } from 'zod';
export const fields = [
  'mood',
  'pain_level',
  'energy_level',
  'sleep_hours',
  'hydration_glasses',
  'symptoms',
  'cravings',
  'free_text',
] as const;
export type Answer = (typeof fields)[number];
export const fieldName: Record<Answer, string> = {
  mood: 'Mood',
  pain_level: 'Pain',
  energy_level: 'Energy',
  sleep_hours: 'Sleep',
  hydration_glasses: 'Hydration',
  symptoms: 'Symptoms',
  cravings: 'Cravings',
  free_text: 'Notes',
};
export const declinedAnswers = z
  .array(z.enum(fields))
  .max(fields.length)
  .refine((items) => new Set(items).size === items.length);
export const cravings = z.string().trim().min(1).max(500).nullable();
type Values = Partial<Record<Answer, number | string | readonly string[] | null>> & {
  declined?: Answer[];
  fetal_kicks?: number | null;
};
export function hasAnswer(values: Values, key: Answer) {
  const value = values[key];
  return typeof value === 'string'
    ? !!value.trim()
    : Array.isArray(value)
      ? value.length > 0
      : value != null;
}
export function hasObservation(values: Values) {
  return values.fetal_kicks != null || fields.some((key) => hasAnswer(values, key));
}
export function checkAnswers(values: Values) {
  const both = values.declined?.find((key) => hasAnswer(values, key));
  if (both)
    return (
      'Clear the answer for ' +
      fieldName[both].toLowerCase() +
      ' or remove it from “Prefer not to say”.'
    );
  if (!values.declined?.length && !hasObservation(values))
    return 'Choose a value, add a note or tell us what you prefer not to answer.';
}
export function observationText(value: { free_text?: string; cravings?: string | null }) {
  return [value.free_text, value.cravings].filter(Boolean).join('. ');
}

export function observationLabel(
  value: { free_text?: string; cravings?: string | null; pain_level?: number | null },
  symptoms: string[],
) {
  return (
    observationText(value) ||
    symptoms.map((s) => s.replaceAll('_', ' ')).join(', ') ||
    (value.pain_level == null ? 'Check-in' : 'Pain ' + value.pain_level + '/10')
  );
}

export const symptomOptions = [
  'Cramps',
  'Cravings',
  'Lower back pain',
  'Bloating',
  'Headache',
  'Fatigue',
  'Nausea',
  'Tender breasts',
  'Brain fog',
  'Insomnia',
  'Heartburn',
  'Swelling',
];
