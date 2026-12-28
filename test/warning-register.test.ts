import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { createNotices, openNotice, readNotice } from '../src/storage/notices.js';
import { profile, now } from './fixtures.js';
import { dashboard } from '../src/agent/context.js';
import { runSchedulerTick } from '../src/domain/scheduler.js';
import { EventBus } from '../src/domain/events.js';
import { describe, it, expect } from 'vitest';
import { evaluateClinicalSafety, safetyVersion, higherSafety } from '../src/domain/safety-rules.js';

const immediate = [
  'I cannot breathe',
  'I am unable to breathe',
  'I am struggling for breath',
  'Difficulty breathing',
  'Chest pressure',
  'My chest feels tight',
  'Pressure in my chest',
  'I lost consciousness',
  'Sudden pain in my lower abdomen',
  'Excruciating pain on one side',
  'I soaked a pad in half an hour',
  'Blood is soaking right through my pad',
  'I have severe cramps with a fever',
  'I have thoughts of harming myself',
  'I’m thinking of hurting the baby',
  'I want to end my life',
];
const maternity = [
  'Spotting',
  'My waters broke',
  'I am leaking amniotic fluid',
  'Movement has changed',
  'My baby is not kicking',
  'I have not felt my baby move',
  'Fewer kicks',
  'My baby isn’t moving as much',
  'I can’t keep any fluids down',
  'I cannot keep water or other fluids down',
  'Severe headache',
  'My headache is not going away',
  'Swelling of my hands',
  'I see flashes',
  'I have blurred vision',
  'A temperature of 38 degrees Celsius',
  '100.4°F',
  'I cannot keep down any water',
];
describe('warning register across available input forms', () => {
  it.each(immediate)('prioritizes immediate emergency help for %s', (text) => {
    for (const mode of ['cycle', 'pregnancy'] as const) {
      for (const input of [{ text }, { symptoms: [text.toLowerCase().replaceAll(' ', '_')] }]) {
        const result = evaluateClinicalSafety({ mode, ...input });
        expect(result.level, text).toBe('urgent');
        expect(result.rulesVersion).toBe(safetyVersion);
        expect(result.bannerBody?.split('.')[0]).toMatch(/emergency/i);
        expect(result.actionAdvice).toEqual([result.bannerBody]);
      }
    }
  });
  it.each(maternity)('matches independent maternal signs without dates for %s', (text) => {
    for (const value of [{ text }, { symptoms: [text.replaceAll(' ', '_')] }]) {
      const result = evaluateClinicalSafety({
        mode: 'cycle',
        currentOrRecentPregnancy: true,
        ...value,
      });
      expect(result.level, text).toBe('urgent');
      expect(result.bannerBody).toMatch(/maternity.*immediately/);
    }
  });
  it.each([
    'Recent birth, my vision changed',
    'I delivered two weeks ago and now have a severe headache',
    'No chest pain or bleeding, but I cannot breathe',
    'I have no suicidal thoughts but I passed out',
    'No changes in movement. I’m pregnant and have a fever.',
    'My pain went from 3/10 to 9/10 in my abdomen',
  ])('preserves a positive sign for %s', (text) =>
    expect(evaluateClinicalSafety({ mode: 'cycle', text }).level).toBe('urgent'),
  );
  it.each([
    'No chest pain or trouble breathing',
    'I do not have a severe headache',
    'No fluid leakage or spotting',
    'I am not having thoughts of harming myself',
    'I have no thoughts of hurting my baby',
    'I have no chest pressure',
    'My temperature is 37.9 °C',
    'I have not lost consciousness',
    'No pain and my baby is kicking normally',
  ])('distinguishes an explicitly negated or routine sign for %s', (text) =>
    expect(evaluateClinicalSafety({ mode: 'pregnancy', text }).level).toBe('normal'),
  );
  it('retains independent emergency wording on a disagreement at the same level', () => {
    const severe = evaluateClinicalSafety({ mode: 'cycle', text: 'I am unable to breathe' });
    const maternal = evaluateClinicalSafety({ mode: 'pregnancy', text: 'Spotting' });
    expect(higherSafety(maternal, severe)).toBe(severe);
    expect(higherSafety(severe, maternal)).toBe(severe);
  });
});

it('the migration preserves an earlier warning beyond the dashboard window without copying its words or assuming it has been read', () => {
  const db = openDatabase(':memory:');
  try {
    const store = repositories(db);
    store.profiles.create(profile);
    db.exec('DROP TABLE safety_notices');
    for (let i = 0; i < 35; i++)
      store.conversations.create({
        id: 'turn-' + i,
        profile_id: profile.id,
        role: 'companion',
        input_mode: 'text',
        transcript: 'private words',
        reply_text: 'private reply',
        safety_level: i === 0 ? 'urgent' : 'normal',
        audio_available: 0,
        cited_memory_ids_json: [],
        cited_record_ids_json: [],
        suggested_activities_json: [],
        created_at: new Date(Date.parse(now) - 3600000 + i * 1000).toISOString(),
      });
    createNotices(db);
    const before = dashboard(store, profile, new Date(now));
    expect(before.conversations).toHaveLength(24);
    expect(before.conversations.every((c) => c.safety_level === 'normal')).toBe(true);
    const notice = before.safetyNotice!;
    expect(notice.action).toBe('general');
    expect(JSON.stringify(db.prepare('SELECT * FROM safety_notices').all())).not.toContain(
      'private',
    );
    const tick = () => runSchedulerTick(new Date(now), db, new EventBus(), profile.id);
    expect(tick()).toEqual([]);
    expect(readNotice(db, profile.id, notice.id, new Date(now))).toBe(true);
    expect(openNotice(db, profile.id)).toBeNull();
    expect(tick().map((m) => m.kind)).toContain('hydration');
    expect(store.conversations.get('turn-0')?.safety_level).toBe('urgent');
  } finally {
    db.close();
  }
});
