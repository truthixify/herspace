import type { Profile, Tables } from '../storage/repositories.js';
import { addDays, daysBetween } from './dates.js';

const guidance = {
  menstrual:
    'Make room for a slower day if you need it. Keep water close and try an iron-rich snack like hummus.',
  follicular:
    'Check in with your energy as bleeding eases. A short walk and a glass of water might feel good.',
  ovulatory:
    'If you feel like moving, pick something you enjoy and pause for water. Your own energy is the best guide.',
  luteal:
    'If your energy dips, try a quieter evening. A handful of pumpkin seeds adds magnesium to a snack.',
};
export type Phase = keyof typeof guidance;
type Period = Pick<Tables['cycle_periods'], 'start_date'>;

function estimate(periods: Period[], fallback: number) {
  const starts = [...new Set(periods.map((p) => p.start_date))].sort().slice(-6);
  const intervals = starts.slice(1).map((end, i) => daysBetween(starts[i]!, end));
  const mean = intervals.length
    ? intervals.reduce((sum, n) => sum + n, 0) / intervals.length
    : fallback;
  const length = Math.max(21, Math.min(45, Math.round(mean)));
  return {
    length,
    starts,
    intervals,
    limited: length !== Math.round(mean),
    varies: new Set(intervals).size > 1,
  };
}
export function averageCycleLength(periods: Period[], fallback: number) {
  return estimate(periods, fallback).length;
}

export function calculateCycle(profile: Profile, periods: Period[], today: string) {
  const history = periods.filter((period) => period.start_date <= today);
  if (profile.last_period_start && profile.last_period_start <= today)
    history.push({ start_date: profile.last_period_start });
  const evidence = estimate(history, profile.average_cycle_length);
  const start = evidence.starts.at(-1);
  if (!start) return null;
  const cycleLength = evidence.length;
  const cycleDay = daysBetween(start, today) + 1;
  const periodLength = profile.average_period_length;
  const ovulationDay = cycleLength - 14;
  const phase: Phase =
    cycleDay <= periodLength
      ? 'menstrual'
      : cycleDay < ovulationDay - 2
        ? 'follicular'
        : cycleDay <= ovulationDay + 1
          ? 'ovulatory'
          : 'luteal';
  const nextPeriodDate = addDays(start, cycleLength);
  const difference = daysBetween(today, nextPeriodDate);
  return {
    evidence,
    cycleLength,
    cycleDay,
    periodLength,
    phase,
    ovulationDay,
    lastPeriodStart: start,
    nextPeriodDate,
    daysUntilNextPeriod: Math.max(0, difference),
    daysOverdue: Math.max(0, -difference),
    fertileWindow: { start: addDays(start, ovulationDay - 6), end: addDays(start, ovulationDay) },
    guidance:
      difference < 0
        ? 'Your period is later than estimated. Log the actual start when you know it.'
        : guidance[phase],
  };
}
export type Cycle = NonNullable<ReturnType<typeof calculateCycle>>;
