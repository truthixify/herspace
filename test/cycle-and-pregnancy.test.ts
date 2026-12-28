import { describe, it, expect } from 'vitest';
import { calculateCycle, averageCycleLength } from '../src/domain/cycle.js';
import { addDays, localTime } from '../src/domain/dates.js';
import { calculatePregnancy } from '../src/domain/pregnancy.js';
import { recommendReliefActivities, reliefCatalog } from '../src/domain/relief-catalog.js';
import { profile, session } from './fixtures.js';

describe('personal cycle', () => {
  const anchor = '2026-12-27';
  const days = (...offsets: number[]) => offsets.map((n) => ({ start_date: addDays(anchor, n) }));
  it('uses up to six distinct sorted starts, a fallback and both bounds', () => {
    expect(averageCycleLength([], 31)).toBe(31);
    expect(averageCycleLength(days(-61, -31, 0), 28)).toBe(31);
    expect(averageCycleLength(days(-600, 0, -30, -30, -60, -90, -120, -150), 28)).toBe(30);
    expect(averageCycleLength(days(-10, 0), 28)).toBe(21);
    expect(averageCycleLength(days(-100, 0), 28)).toBe(45);
    expect(calculateCycle(profile, days(-61, -31, 0, 5), anchor)?.cycleLength).toBe(31);
    expect(calculateCycle({ ...profile, last_period_start: null }, [], anchor)).toBeNull();
  });
  it.each([
    [1, 'menstrual'],
    [5, 'menstrual'],
    [6, 'follicular'],
    [11, 'follicular'],
    [12, 'ovulatory'],
    [15, 'ovulatory'],
    [16, 'luteal'],
    [28, 'luteal'],
  ] as const)('day %i is %s', (day, phase) => {
    expect(calculateCycle(profile, [], addDays(anchor, day - 1))).toMatchObject({
      cycleDay: day,
      phase,
      nextPeriodDate: '2027-01-24',
      daysUntilNextPeriod: 29 - day,
      fertileWindow: { start: '2027-01-04', end: '2027-01-10' },
    });
  });
  it('keeps the last actual start for overdue cycles and counts calendar days through DST', () => {
    expect(calculateCycle(profile, [], addDays(anchor, 50))).toMatchObject({
      cycleDay: 51,
      daysOverdue: 22,
      daysUntilNextPeriod: 0,
    });
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(localTime(new Date('2026-03-08T07:00:00Z'), 'America/New_York')).toEqual({
      date: '2026-03-08',
      time: '03:00',
    });
  });
});

describe('pregnancy calendar', () => {
  const dates = { lmp_date: '2026-08-21', due_date: null };
  it('uses LMP or explicit due date with the same calendar result', () => {
    const result = calculatePregnancy(dates, '2026-12-28');
    expect(result).toMatchObject({
      gestationalDays: 129,
      gestationalWeeks: 18,
      remainderDays: 3,
      trimester: 2,
      estimatedDueDate: '2027-05-28',
      milestone: { size: 'A sweet potato' },
    });
    expect(calculatePregnancy({ lmp_date: null, due_date: '2027-05-28' }, '2026-12-28')).toEqual(
      result,
    );
    expect(
      calculatePregnancy(
        { ...dates, lmp_date: '2026-01-01', due_date: '2027-05-28' },
        '2026-12-28',
      ),
    ).toEqual(result);
    expect(calculatePregnancy(dates, '2026-01-01')).toBeNull();
    expect(calculatePregnancy(profile, '2026-12-28')).toBeNull();
  });
  it('supplies a distinct milestone and an appointment question across all weeks', () => {
    const questions = new Set<string>();
    for (let week = 1; week <= 42; week++) {
      const data = calculatePregnancy(dates, addDays(dates.lmp_date, week * 7 + 6))!;
      expect(data).toMatchObject({
        gestationalWeeks: week,
        remainderDays: 6,
        trimester: week <= 13 ? 1 : week <= 27 ? 2 : 3,
      });
      for (const field of Object.values(data.milestone)) expect(field.length).toBeGreaterThan(3);
      questions.add(data.milestone.question);
    }
    expect(questions.size).toBe(42);
    expect(calculatePregnancy(dates, addDays(dates.lmp_date, 302))?.gestationalWeeks).toBe(42);
  });
});

describe('comfort suggestions', () => {
  it('curates distinct usable activities and ranks symptoms, phase and past results', () => {
    expect(new Set(reliefCatalog.map((a) => a.id)).size).toBeGreaterThanOrEqual(14);
    for (const a of reliefCatalog) {
      expect(a.steps.length).toBeGreaterThanOrEqual(2);
      expect(a.gentleNote).toBeTruthy();
      expect(a.durationMinutes).toBeGreaterThan(0);
    }
    const request = {
      mode: 'cycle',
      phase: 'luteal',
      symptoms: ['lower_back_pain'],
      sessions: [],
    } as const;
    const run = (sessions: (typeof session)[]) =>
      recommendReliefActivities({ ...request, symptoms: [...request.symptoms], sessions });
    expect(run([])[0]?.id).toBe('back-release');
    expect(run([session])[0]?.id).toBe('heat-wrap');
    expect(run([{ ...session, helped: -1, pain_after: 9 }])[0]?.id).toBe('back-release');
    expect(run([{ ...session, completed_at: null }])).toEqual(run([]));
  });
  it.each([1, 2, 3] as const)('cannot promote excluded activities in trimester %s', (trimester) => {
    const result = recommendReliefActivities({
      mode: 'pregnancy',
      trimester,
      symptoms: ['cramps', 'lower_back_pain'],
      sessions: [session],
    });
    expect(result.length).toBeGreaterThan(4);
    expect(
      result.every(
        (activity) => activity.pregnancySafe && activity.trimestersAllowed.includes(trimester),
      ),
    ).toBe(true);
    expect(result.map((a) => a.id)).not.toContain('heat-wrap');
    expect(result.map((a) => a.id)).not.toContain('back-release');
    expect(result[0]?.id).toBe('side-rest');
  });
});
