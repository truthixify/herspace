import { z } from 'zod';

export const pregnancyContext = z.enum(['current', 'recent', 'uncertain']);
export type PregnancyContext = z.infer<typeof pregnancyContext>;
export const pregnancyLabels = {
  current: 'Pregnant now',
  recent: 'Pregnant in the past year, not currently',
  uncertain: 'Not sure if I’m pregnant',
} satisfies Record<PregnancyContext, string>;

export const trackingStatus = z.enum([
  'cycle',
  'wellbeing',
  'quiet',
  'recovery',
  'active',
  'undated',
  'paused',
  'beyond-range',
]);
export type TrackingStatus = z.infer<typeof trackingStatus>;

export function ongoingPregnancy(status: TrackingStatus) {
  return (
    status === 'active' || status === 'undated' || status === 'paused' || status === 'beyond-range'
  );
}

export function screeningContext(
  tracking: {
    trackingStatus: TrackingStatus;
    currentOrRecentPregnancy: boolean;
    pregnancyContext?: PregnancyContext | null;
  },
  answer?: PregnancyContext | null,
): PregnancyContext | null {
  if (ongoingPregnancy(tracking.trackingStatus)) return 'current';
  return (
    answer ??
    (tracking.pregnancyContext === 'uncertain'
      ? 'uncertain'
      : tracking.currentOrRecentPregnancy
        ? 'recent'
        : null)
  );
}

export const bleedingOptions = ['Spotting', 'Bleeding', 'Heavy bleeding'] as const;
export const maternalWarnings = [
  'Vision changes',
  'Severe headache',
  'High fever',
  'Swollen hands',
  'Face swelling',
  'Cannot keep fluids down',
] as const;
export const pregnancyWarnings = ['Reduced fetal movement', 'Fluid leakage'] as const;
export const symptomKey = (label: string) => label.toLowerCase().replaceAll(' ', '_');
