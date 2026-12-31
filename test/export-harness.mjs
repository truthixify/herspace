import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { privateServices } from './route-harness.mjs';

export async function personalExport(t) {
  const s = await privateServices(t);
  const a = await s.account();
  const client = a.client('android');
  const setup = await a.web.captured('profile/setup', { goal: 'cycle' }, randomUUID(), 'PUT');
  assert.equal(setup.status, 200);
  const logDate = new Date(Date.parse(setup.body.date + 'T00:00:00.000Z') - 86400000 * 2)
    .toISOString()
    .slice(0, 10);
  const captured = await client.captured('logs', {
    timeZone: 'Asia/Tokyo',
    occurredAt: logDate + 'T05:30:00.000Z',
    log_date: logDate,
    free_text: 'Isolated test · π\nsecond line',
    pain_level: 4,
    energy_level: 3,
    sleep_hours: 6.5,
    hydration_glasses: 0,
  });
  assert.equal(captured.status, 200);
  const path = 'history/log/' + captured.body.log.id;
  const changed = await a.web.send(path, {
    method: 'PATCH',
    headers: { 'if-match': '"1"' },
    body: { pain_level: 2 },
  });
  assert.equal(changed.status, 200);
  const accepted = (await client.send(path)).body;
  assert.equal(
    (
      await a.web.captured(
        'inbox/preferences',
        { category: 'routine', enabled: false, revision: 0 },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  async function prepare(format) {
    const action = await s.elevated(a, a.web, 'export', randomUUID(), { type: 'export', format });
    return a.web.send('exports', {
      headers: action.headers,
      body: { operationId: action.operation, format },
    });
  }
  async function transfer(format) {
    const request = await prepare(format);
    assert.equal(request.status, 200);
    const url = 'exports/' + request.body.id + '/download';
    const reply = await a.web.send(url);
    assert.equal(reply.status, 200);
    assert.equal(reply.raw.byteLength, Number(reply.headers['content-length']));
    assert.equal((await a.web.send(url)).status, 410);
    return reply.raw;
  }
  return { s, a, client, prepare, transfer, accepted, logDate };
}
