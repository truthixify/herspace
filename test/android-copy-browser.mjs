import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { isolatedInstall } from './installed-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('Android asks for a file before consuming the private export and rechecks the selection after a cold start', async (t) => {
  const bytes = [];
  let cancel = true,
    destination,
    request;
  const copy = (method, value) => {
    if (method === 'chooseCopy') {
      assert.deepEqual(Object.keys(value).sort(), ['format', 'source']);
      if (cancel) return {};
      destination = { ...value, id: randomUUID() };
      return { id: destination.id };
    }
    if (method === 'selectedCopy')
      return destination &&
        value.source === destination.source &&
        value.format === destination.format
        ? { id: destination.id }
        : {};
    if (method === 'discardCopy') {
      destination = undefined;
      return {};
    }
    assert.equal(value.id, destination.id);
    if (method === 'beginCopy') {
      request = value;
      assert.equal(value.format, 'history-text');
      return {};
    }
    if (method === 'appendCopy') {
      assert.equal(value.offset, Buffer.concat(bytes).length);
      bytes.push(Buffer.from(value.data, 'base64'));
      return { received: Buffer.concat(bytes).length };
    }
    assert.equal(method, 'finishCopy');
    const saved = Buffer.concat(bytes);
    assert.equal(saved.length, request.bytes);
    assert.equal(createHash('sha256').update(saved).digest('hex'), request.sha256);
    return { saved: true };
  };
  const { s, a, client, click, page, button, app } = await isolatedInstall(t, 'android', {
    copy,
    goal: 'cycle',
  });
  const note = randomUUID();
  assert.equal((await client.captured('logs', { free_text: note })).status, 200);
  const proof = await s.elevated(a, client, 'export', randomUUID(), {
    type: 'export',
    format: 'text',
  });
  const result = await client.send('exports', {
    body: { format: 'text', operationId: proof.operation },
    headers: proof.headers,
  });
  assert.equal(result.status, 200);
  const enter = async () => {
    await click('Account & privacy');
    await click('Export my history');
  };
  await enter();
  await click('Download text');
  await page.getByText(/Save cancelled/).waitFor();
  assert.equal((await client.send('exports/' + result.body.id)).body.status, 'ready');
  assert.equal(bytes.length, 0);
  cancel = false;
  await click('Download text');
  await button('Save to selected file').waitFor();
  assert.equal(destination.source, result.body.id);
  await page.reload();
  await enter();
  await button('Save to selected file').waitFor();
  await auditScreen(page, 'light', 'Android private file selection');
  assert.equal(bytes.length, 0);
  await click('Save to selected file');
  await page.getByText('Saved a copy to the location you chose.').waitFor();
  assert.ok(Buffer.concat(bytes).toString().includes(note));
  assert.deepEqual((await client.send('exports/available')).body.tickets, []);
  assert.equal((await client.send('exports/' + result.body.id + '/download')).status, 410);
  assert.deepEqual(app.errors, []);
});
