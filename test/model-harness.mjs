import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { rolesFor, withPartners, qualify } from './partner-harness.mjs';
import { privateServices } from './route-harness.mjs';
export const routes = ['openai', 'anthropic', 'google-gemini', 'openrouter'];
export const select = (focus, opening = 'plan', activityId = null) => ({
  opening,
  focus,
  activityId,
});
export function response(role, choice, patch = {}) {
  const { provider, model } = role;
  const text = JSON.stringify(choice);
  const id = randomUUID();
  if (provider === 'google-gemini')
    return {
      responseId: id,
      modelVersion: model,
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }],
      ...patch,
    };
  if (provider === 'anthropic')
    return {
      id,
      model,
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
      ...patch,
    };
  return {
    id,
    model,
    ...(provider === 'openrouter' ? { provider: 'Reviewed' } : {}),
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
    ...patch,
  };
}
export function prepareModel(s, provider) {
  const role = rolesFor(s).find((c) => c.role === 'llm');
  role.provider = provider;
  role.model = (provider === 'openrouter' ? 'reviewed/' : '') + 'qualified-' + provider;
  if (provider === 'openrouter') role.downstream = 'reviewed';
  const path =
    '/v1/gateway/' +
    provider +
    '/' +
    role.connection +
    {
      openai: '/v1/chat/completions',
      anthropic: '/v1/messages',
      'google-gemini': '/v1beta/models/' + role.model + ':generateContent',
      openrouter: '/api/v1/chat/completions',
    }[provider];
  return { role, path };
}
export async function attachModel(t, s, a, provider, accept = true) {
  const { role, path } = prepareModel(s, provider);
  const p = await withPartners(s, a, [role]);
  assert.equal((await qualify(s, [p.settings])).issues, 0);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const decision = async () => (await p.decisions()).find((c) => c.purpose === 'model');
  const allow = async (enabled) =>
    assert.equal((await p.decide(await decision(), enabled)).status, 200);
  const answer = (choice, patch = {}, reply = {}) =>
    p.write(p.roles, { [path]: { status: 200, body: response(role, choice, patch), ...reply } });
  const calls = () => p.requests();
  const chat = async (text) => {
    const r = await a.web.send('companion/chat', { body: { text } });
    assert.equal(r.status, 200, r.body.error);
    return r.body;
  };
  const state = async () => (await a.web.send('state')).body;
  const proceed = () =>
    writeFileSync(a.service.env.HERSPACE_DB_PATH + '.proceed', '', { mode: 0o600 });
  const outcome = async (helped = 1) => {
    const first = await a.web.captured('relief/sessions', {
      action: 'start',
      activity_id: 'slow-breath',
      pain_before: 4,
    });
    assert.equal(first.status, 200, first.body.error);
    const id = first.body.session.id;
    const saved = await a.web.captured('relief/sessions', {
      action: 'complete',
      id,
      revision: 1,
      pain_after: 2,
      notes: 'For cramps. Private observation.',
      helped,
      occurredAt: new Date().toISOString(),
    });
    assert.equal(saved.status, 200, saved.body.error);
    return id;
  };
  if (accept) await allow(true);
  return { s, a, p, role, path, decision, allow, answer, chat, state, db, calls, proceed, outcome };
}
export async function modelAccount(t, provider = 'openai', accept = true) {
  const s = await privateServices(t);
  const a = await s.account();
  const setup = await a.web.captured(
    'profile/setup',
    { goal: 'cycle', declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(setup.status, 200);
  const result = await attachModel(t, s, a, provider, accept);
  return { ...result, date: setup.body.date };
}
