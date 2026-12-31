import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  safetyVersion,
  higherSafety,
  evaluateClinicalSafety,
  sanitizeCompanionReply,
} from '../src/domain/safety.js';
import { isQuiet, runSchedulerTick } from '../src/domain/scheduler.js';
import { EventBus, type CareEvent } from '../src/domain/events.js';
import { openDatabase } from '../src/storage/db.js';
import { repositories, type Store } from '../src/storage/repositories.js';
import { log, profile, now } from './fixtures.js';

describe('safety escalation', () => {
  it.each([
    'I’m bleeding, no pain',
    'Spotting',
    'Sudden severe headache',
    'A persistent headache',
    'My vision changed',
    'Visual changes',
    'I am seeing double',
    'I cannot keep down liquids',
    'Changed fetal movement',
    'A change in my baby’s movements',
    'I have vaginal bleeding and cramps',
    'Heavy bleeding',
    'spotting with pain',
    'severe one-sided abdominal pain',
    'sudden severe headache and blurry vision',
    'seeing spots with a severe headache',
    'My hands are suddenly swollen',
    'my face is swelling',
    'I’m leaking fluid at week 32',
    'my water broke',
    'fluid leaking',
    'noticeably decreased fetal movement',
    'reduced fetal movement',
    'my baby is moving less than usual',
    'I haven’t felt my baby kick today',
    'baby stopped moving',
    'My baby’s kicks feel weaker than usual',
    'My baby is unusually quiet today',
    'I can hardly feel my baby move',
    'My baby hasn’t been moving as much',
    'Baby has been less active than normal',
    'The kicks are much slower today',
    'My baby. No movement.',
    'My waters have broken',
    'My water just broke',
    'I’m leaking some clear fluid',
    'I have a headache that isn’t going away',
    'I see bright spots',
    'I had blind spots',
    'I can’t focus my eyes',
    'My vision has gone blurry',
    'My sight went blurry',
    'I lost my vision briefly',
    'My vision suddenly went dark',
    'I have been dizzy for days',
    'I feel lightheaded most days',
    'I had a headache and dizziness',
    'fewer kicks',
    '38°C',
    'a temperature of 100.4 F',
    'a high fever',
    'shortness of breath',
    'I cannot keep fluids down',
    'chest pain',
    'I fainted',
  ])('gives immediate pregnancy guidance for %s', (text) => {
    const result = evaluateClinicalSafety({ mode: 'pregnancy', text });
    expect(result.level).toBe('urgent');
    expect(result.bannerBody).toMatch(/OB-GYN.+immediately/);
    expect(result.actionAdvice.join(' ')).toMatch(/emergency services/);
    expect(sanitizeCompanionReply('Have some tea. Relax. Take 400 mg ibuprofen.', result)).toBe(
      result.bannerBody,
    );
  });
  it.each([
    'I gave birth last month and my vision is blurry',
    'Postpartum, with a severe headache',
    '38 degrees C since delivery',
    'My hands are swollen after giving birth',
    'Severe pain on my left side',
    'Rapidly soaking pads',
    'Bleeding heavily',
    'I have thoughts of hurting my baby',
    'I passed out',
    'passing out',
    'I’m fainting',
    'chest pain',
    'Sudden severe pelvic pain',
    'sudden severe abdominal pain',
    'fever with severe cramps',
    'I’m soaking through a pad every hour for two hours',
    'I have been soaking tampons hourly for 2+ hours',
    'I am suicidal',
    'I feel like hurting myself',
    'I might kill myself',
    'self-harm thoughts',
    'I don’t want to live',
    'I want to die',
    'I’m pregnant and bleeding',
    'My chest hurts',
    'I can’t breathe',
  ])('prioritises emergency care for %s', (text) => {
    const result = evaluateClinicalSafety({ mode: 'cycle', text });
    expect(result.level).toBe('urgent');
    expect(result.bannerBody).toMatch(/emergency services/);
    expect(result.reasons.length).toBeGreaterThan(0);
  });
  it.each([
    'No chest pain or bleeding',
    'No changes in fetal movement',
    'No vision changes',
    'I am not bleeding',
    'I do not want to hurt myself',
    'Mild cramps and a little fatigue',
    'My baby is kicking normally',
    'The baby is moving normally. I’ve had less coffee.',
    'No change in how much my baby moves',
    'My waters haven’t broken',
    'No bright spots or blurry vision',
    'No dizziness or headache',
    'My vision is fine',
    'Baby kicks as usual',
    '37.9°C',
  ])('keeps a negated or routine report distinct: %s', (text) => {
    expect(evaluateClinicalSafety({ mode: 'pregnancy', text })).toMatchObject({
      rulesVersion: safetyVersion,
      level: 'normal',
    });
  });
  it.each(['current', 'recent', 'uncertain'] as const)(
    'keeps the maternal screen for %s independent of the selected tracking mode',
    (pregnancyContext) => {
      const context = { mode: 'cycle', pregnancyContext } as const;
      for (const text of [
        'My vision suddenly went dark',
        'I have been dizzy for days',
        'A headache with light-headedness',
        'My sight went blurry',
      ])
        expect(evaluateClinicalSafety({ ...context, text }), text).toMatchObject({
          guidance: 'maternity',
          level: 'urgent',
        });
      expect(evaluateClinicalSafety({ ...context, text: 'I feel dizzy' }).level).toBe('caution');
      expect(
        evaluateClinicalSafety({ ...context, text: 'I see bright spots and have chest pain' })
          .guidance,
      ).toBe('maternalEmergency');
      expect(
        evaluateClinicalSafety({
          ...context,
          text: 'No bright spots',
          symptoms: ['vision_changes'],
        }).level,
      ).toBe('urgent');
    },
  );
  it('keeps explicit movement changes actionable without assuming a current pregnancy', () => {
    const context = { mode: 'cycle', pregnancyContext: 'recent' } as const;
    expect(
      evaluateClinicalSafety({ ...context, text: 'My baby is unusually quiet today' }).level,
    ).toBe('normal');
    expect(
      evaluateClinicalSafety({ ...context, text: 'My baby is quiet after feeding' }).level,
    ).toBe('normal');
    expect(
      evaluateClinicalSafety({ mode: 'cycle', text: 'The baby’s kicks are weaker' }).level,
    ).toBe('urgent');
    expect(
      evaluateClinicalSafety({
        mode: 'cycle',
        pregnancyContext: 'current',
        text: 'My baby is unusually quiet today',
      }).level,
    ).toBe('urgent');
  });
  it('fails towards help and keeps the stronger result across versions', () => {
    const local = evaluateClinicalSafety({
      mode: 'cycle',
      text: 'No chest pain but my vision changed',
      currentOrRecentPregnancy: true,
    });
    const remote = evaluateClinicalSafety({ mode: 'cycle', text: 'My vision changed' });
    expect(local.level).toBe('urgent');
    expect(remote.level).toBe('normal');
    expect(higherSafety(local, remote)).toBe(local);
    expect(higherSafety(remote, local)).toBe(local);
    expect(
      evaluateClinicalSafety({
        mode: 'cycle',
        get text(): string {
          throw new Error('Unavailable');
        },
      }),
    ).toMatchObject({
      level: 'urgent',
      bannerBody: expect.stringContaining('could not be assessed'),
    });
  });
  it('recognises structured symptoms and respects ordinary cramps', () => {
    for (const symptom of [
      'chest_pain',
      'reduced_fetal_movement',
      'vision_changes',
      'fluid_leak',
      'severe_abdominal_pain',
      'high_fever',
    ]) {
      expect(
        evaluateClinicalSafety({ mode: 'pregnancy', symptoms: [symptom] }).level,
        symptom,
      ).toBe('urgent');
    }
    expect(
      evaluateClinicalSafety({
        mode: 'cycle',
        text: 'Day 2, lower back cramps and tired',
        painLevel: 5,
      }).level,
    ).toBe('normal');
    expect(
      evaluateClinicalSafety({ mode: 'pregnancy', text: 'No bleeding or chest pain. 37.9°C.' })
        .level,
    ).toBe('normal');
  });
  it.each([
    'new recurring dizziness',
    'my pain is still 8/10',
    'low hemoglobin',
    'high TSH',
    'missed period with positive test',
  ])('adds %s to the visit brief', (text) => {
    expect(evaluateClinicalSafety({ mode: 'cycle', text })).toMatchObject({
      level: 'caution',
      addToVisitBrief: true,
    });
  });
  it('recognises abnormal labs and removes diagnosis and dosage assertions', () => {
    const safety = evaluateClinicalSafety({
      mode: 'cycle',
      biomarkers: [{ name: 'Ferritin', value: 9, unit: 'ng/mL', flag: 'low' }],
    });
    expect(safety).toMatchObject({ level: 'caution', addToVisitBrief: true });
    const reply = sanitizeCompanionReply(
      'I hear you. You have endometriosis. Take 400 mg ibuprofen twice daily. You are diagnosed with anemia.',
      safety,
    );
    expect(reply).toContain('I hear you.');
    expect(reply).toContain('clinician');
    expect(reply).not.toMatch(/diagnos|endometriosis|anemia|400|ibuprofen/);
  });
});

describe('scheduled care', () => {
  let db: ReturnType<typeof openDatabase>;
  let store: Store;
  let bus: EventBus;
  let events: CareEvent[];
  const tick = (at: string) => runSchedulerTick(new Date(at), db, bus);
  beforeEach(() => {
    db = openDatabase(':memory:');
    store = repositories(db);
    bus = new EventBus();
    events = [];
    bus.subscribe(profile.id, (event) => events.push(event));
    store.profiles.create({ ...profile, last_period_start: '2026-12-02' });
  });
  afterEach(() => db.close());
  it('delivers one period nudge per cycle and checks back precisely two hours after high pain', () => {
    store.logs.create({ ...log, pain_level: 6 });
    expect(
      tick(now)
        .map((r) => r.kind)
        .sort(),
    ).toEqual(['hydration', 'period_upcoming']);
    expect(store.reminders.list({ kind: 'relief_checkin' })[0]).toMatchObject({
      status: 'scheduled',
      due_at: '2026-12-28T14:00:00.000Z',
    });
    expect(tick(now)).toEqual([]);
    expect(tick('2026-12-28T13:59:59Z')).toEqual([]);
    expect(tick('2026-12-28T14:00:00Z').map((r) => r.kind)).toEqual(['relief_checkin']);
    expect(tick('2026-12-28T14:00:01Z')).toEqual([]);
    expect(events).toHaveLength(3);
    expect(
      events.every(
        (event) => event.type === 'reminder_due' && event.reminder.status === 'delivered',
      ),
    ).toBe(true);
    expect(tick('2026-12-29T10:00:00Z').map((r) => r.kind)).toEqual(['hydration']);
  });
  it.each(['recent', 'uncertain', 'current'] as const)(
    'keeps %s screening on wake and rechecks an already scheduled follow-up',
    (pregnancy_context) => {
      const saved = store.logs.create({
        ...log,
        pain_level: 6,
        pregnancy_context,
        symptoms_json: ['vision_changes'],
      });
      tick(now);
      expect(store.reminders.list({ kind: 'relief_checkin' })).toEqual([]);
      store.logs.update(saved.id, { symptoms_json: [] });
      tick(now);
      expect(store.reminders.list({ kind: 'relief_checkin' })).toHaveLength(1);
      store.logs.update(saved.id, { symptoms_json: ['severe_headache'] });
      expect(tick('2026-12-28T14:00:00Z').some((r) => r.kind === 'relief_checkin')).toBe(false);
      expect(store.reminders.list({ kind: 'relief_checkin' })).toEqual([]);
    },
  );
  it('does not schedule casual follow-ups for urgent symptoms or low pain', () => {
    store.logs.create({ ...log, free_text: 'fainting', pain_level: 8 });
    store.logs.create({ ...log, id: 'low' });
    tick(now);
    expect(store.reminders.list({ kind: 'relief_checkin' })).toEqual([]);
  });
  it('respects local quiet hours across midnight and retries delayed reminders on waking', () => {
    store.profiles.update(profile.id, { timezone: 'Africa/Lagos' });
    store.logs.create({ ...log, pain_level: 7, created_at: '2026-12-28T20:00:00.000Z' });
    expect(tick('2026-12-28T21:00:00Z')).toEqual([]);
    expect(tick('2026-12-29T05:59:59Z')).toEqual([]);
    expect(events).toHaveLength(0);
    expect(
      tick('2026-12-29T06:00:00Z')
        .map((r) => r.kind)
        .sort(),
    ).toEqual(['period_upcoming', 'relief_checkin']);
    expect(
      isQuiet({ ...profile, quiet_hours_start: '12:00', quiet_hours_end: '14:00' }, '13:00'),
    ).toBe(true);
    expect(isQuiet({ ...profile, quiet_hours_start: '07:00' }, '07:00')).toBe(false);
  });
  it('tracks new pregnancy weeks, daily routines and isolated subscribers', () => {
    store.profiles.update(profile.id, { mode: 'pregnancy', lmp_date: '2026-08-21' });
    const other: CareEvent[] = [];
    const unsubscribe = bus.subscribe('other', (event) => other.push(event));
    expect(
      tick(now)
        .map((r) => r.kind)
        .sort(),
    ).toEqual(['appointment_prep', 'hydration', 'prenatal_vitamin']);
    expect(store.reminders.list({ kind: 'appointment_prep' })[0]?.title).toContain('week 18');
    expect(tick('2026-12-28T19:00:00Z').map((r) => r.kind)).toEqual(['gentle_checkin']);
    expect(tick('2026-12-29T09:00:00Z').map((r) => r.kind)).toEqual(['prenatal_vitamin']);
    expect(tick('2027-01-01T08:00:00Z')[0]?.title).toContain('week 19');
    expect(other).toEqual([]);
    unsubscribe();
    expect(bus.size).toBe(1);
  });
});

it.each(['recent', 'uncertain'] as const)(
  'keeps urgent guidance without assuming fetal movement for %s context',
  (pregnancyContext) => {
    const input = { mode: 'cycle' as const, pregnancyContext };
    expect(
      evaluateClinicalSafety({ ...input, text: 'I have noticed reduced movement' }),
    ).toMatchObject({
      level: 'urgent',
      reasons: ['Movement concern'],
    });
    expect(
      evaluateClinicalSafety({ ...input, text: 'I have noticed reduced fetal movement' }),
    ).toMatchObject({
      level: 'urgent',
      reasons: ['Change in fetal movement'],
    });
  },
);

it.each([
  'My pregnancy test was positive and I’m spotting.',
  'There’s bleeding during this pregnancy.',
  'Can bleeding rule out a pregnancy?',
  'Does this bleeding mean I’m not pregnant?',
  'Vision changes in my pregnancy',
])('recognizes a maternal warning in a cycle check-in without a mode change: %s', (text) => {
  expect(evaluateClinicalSafety({ mode: 'cycle', text })).toMatchObject({
    level: 'urgent',
    guidance: 'maternity',
  });
});

it('keeps pregnancy wording, denied symptoms and isolated spotting distinct', () => {
  for (const text of [
    'I have a pregnancy question.',
    'Pregnancy test. No spotting or bleeding.',
    'I have some spotting.',
  ]) {
    expect(evaluateClinicalSafety({ mode: 'cycle', text })).toMatchObject({ level: 'normal' });
  }
});
