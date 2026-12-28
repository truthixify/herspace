import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { addDays } from '../src/domain/dates.ts';
import { privateServices } from './route-harness.mjs';

export async function planner(t, entry) {
  const s = entry?.s ?? (await privateServices(t));
  const a = entry?.a ?? (await s.account());
  const init = entry
    ? await a.web.send('state')
    : await a.web.captured(
        'profile/setup',
        { goal: 'cycle', declineSharing: true },
        randomUUID(),
        'PUT',
      );
  assert.equal(init.status, 200, init.body.error);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const day = (n) => addDays(init.body.date, n);
  const range = { from: day(-89), to: day(0) };
  const plan = {
    title: 'Consultation',
    date: day(3),
    time: '16:30',
    zone: 'Africa/Lagos',
    questions: ['How should I record changes?'],
    checklist: [{ text: 'Bring notes', done: false }],
    reminder: { date: day(2), time: '11:00' },
    range,
    selected: [],
    includeAppointment: true,
  };
  const state = async () => (await a.web.send('state')).body;
  const sources = async (dates = range, extra = {}) => {
    const result = await a.web.send(
      'vault/brief-sources?' + new URLSearchParams({ ...dates, ...extra }),
    );
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const version = (r) => ({ 'if-match': '"' + r + '"' });
  const edit = (
    visit,
    body,
    client = a.web,
    event = randomUUID(),
    occurredAt = new Date().toISOString(),
  ) =>
    client.send('appointments/' + visit.id, {
      method: 'PATCH',
      headers: { ...version(visit.revision), 'idempotency-key': event },
      body: { ...body, clientEventId: event, timeZone: 'UTC', origin: client.channel, occurredAt },
    });
  const pick = async (
    visit,
    selected = visit?.selected ?? [],
    dates = range,
    questions = visit?.questions ?? [],
  ) => {
    const { stamp, total } = await sources(dates);
    return {
      appointmentId: visit?.id ?? null,
      appointmentRevision: visit?.revision ?? null,
      includeAppointment: !!visit,
      range: dates,
      questions,
      selected,
      omissions: { stamp, count: total - selected.length },
    };
  };
  const post = (selection, previewId, client = a.web) =>
    client.send('vault/visit-brief', {
      body: { action: previewId ? 'keep' : 'preview', selection, previewId },
    });
  return { a, s, db, day, range, plan, state, sources, version, edit, pick, post };
}
