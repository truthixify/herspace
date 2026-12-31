import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedInstall } from './installed-harness.mjs';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

const start = async (owner) => {
  const { page, click } = owner;
  await click('Care');
  await page
    .locator('.activities[aria-busy=false] button')
    .filter({ hasText: 'One minute to breathe' })
    .click();
  await page.getByText(/Skip the counts/).waitFor();
  await click('Start timer');
  await page.getByRole('timer').waitFor();
};
const read = (db) => db.prepare('SELECT * FROM care_timers').get();

test('one real minute, leaving and reopening the sheet, pausing, reloading and submitting only once', async (t) => {
  const owner = await daily(t),
    { page, db, click, button } = owner;
  await start(owner);
  const first = read(db);
  assert.equal(first.duration_ms, 60000);
  await page.getByRole('timer').filter({ hasText: '00:5' }).waitFor();
  await click('Pause timer');
  await button('Resume timer').waitFor();
  const paused = read(db);
  assert.equal(paused.session_id, first.session_id);
  assert.ok(paused.elapsed_ms >= 1000);
  const label = await page.getByRole('timer').innerText();
  await auditScreen(page, 'light', 'paused care session');
  await page.reload();
  assert.equal(new URL(page.url()).hash, '#care');
  await page.locator('.last-care').getByText('Paused', { exact: true }).waitFor();
  await button('Review session').waitFor();
  await click('Today');
  await button('Quick check-in').waitFor();
  await page.locator('.care-feature').filter({ hasText: 'Continue' }).click();
  await button('Resume timer').waitFor();
  assert.equal(await page.getByRole('timer').innerText(), label);
  await click('Resume timer');
  await button('Pause timer').waitFor();
  const resumed = read(db);
  assert.equal(resumed.elapsed_ms, paused.elapsed_ms);
  await click('Close');
  await click('Today');
  await page.locator('.care-feature').click();
  await page.getByText(/Time’s up/).waitFor({ timeout: first.duration_ms + 6300 });
  await auditScreen(page, 'light', 'optional care outcome');
  await button('Save feedback').dblclick();
  await page.getByText('Session saved').waitFor();
  const finished = read(db);
  assert.equal(finished.session_id, first.session_id);
  assert.equal(finished.elapsed_ms, 60000);
  assert.equal(finished.state, 'completed');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM write_receipts WHERE operation=?').get('complete').n,
    1,
  );
  const row = db.prepare('SELECT * FROM relief_sessions').get();
  assert.deepEqual([row.pain_before, row.pain_after, row.helped], [null, null, null]);
  const wall = Date.parse(finished.changed_at) - Date.parse(first.changed_at);
  const frozen = Date.parse(resumed.changed_at) - Date.parse(paused.changed_at);
  assert.ok(wall >= frozen + 60000);
  t.diagnostic(
    'Wall ' +
      wall +
      ' ms, paused ' +
      frozen +
      ' ms, accepted active ' +
      finished.elapsed_ms +
      ' ms. One completion.',
  );
  await click('Back to Care');
  await page.locator('.last-care').filter({ hasText: 'no rating' }).waitFor();
  await owner.close();
});

test('a second device takes over explicitly, extends, stops and reports the result. Changed eligibility preserves history', async (t) => {
  const owner = await daily(t),
    { page, click, db, a } = owner;
  const peer = await owner.open(a.client());
  await start(owner);
  await peer.click('Care');
  await peer.click('Review session');
  await peer.button('Continue on this device').waitFor();
  assert.equal(await peer.page.getByRole('timer').count(), 0);
  await peer.click('Continue on this device');
  await peer.button('Resume timer').waitFor();
  await owner.button('Continue on this device').waitFor();
  assert.equal(await page.getByRole('timer').count(), 0);
  const before = await peer.page.getByRole('timer').innerText();
  const extended = peer.page.waitForResponse(
    (r) => r.url().endsWith('/api/relief/sessions') && r.request().method() === 'POST',
  );
  await peer.click('Add one minute');
  const response = await extended;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).timer.durationMs, 120000);
  const [minutes, seconds] = before.split(':');
  await peer.page
    .getByRole('timer')
    .filter({ hasText: String(Number(minutes) + 1).padStart(2, '0') + ':' + seconds })
    .waitFor();
  await peer.page
    .getByRole('timer')
    .filter({ hasText: /01:|02:/ })
    .waitFor();
  assert.equal(read(db).duration_ms, 120000);
  await peer.click('Resume timer');
  await peer.button('Pause timer').waitFor();
  await peer.click('Finish early');
  await peer.page.getByText('No', { exact: true }).click();
  await peer.page.getByLabel('Notes, if you like').fill('My own review');
  await peer.click('Save feedback');
  await peer.page.getByText('Session saved').waitFor();
  await peer.click('Back to Care');
  await peer.page.getByText(/reported this didn’t help/).waitFor();
  await page.getByText(/session has ended/).waitFor();
  await click('Back to Care');
  await page.locator('.activities button').filter({ hasText: 'A warm wrap for cramps' }).click();
  await click('Start timer');
  await page.getByRole('timer').waitFor();
  assert.equal(await owner.button('Add one minute').count(), 0);
  assert.equal((await a.web.captured('pregnancies', {})).status, 200);
  await page.getByText('Your tracking settings changed', { exact: true }).waitFor();
  assert.equal(await page.getByRole('timer').count(), 0);
  await click('Review session');
  await page.getByText(/activity can’t continue/).waitFor();
  await click('Cancel session');
  await click('Confirm cancellation');
  await page.getByText('Session cancelled').waitFor();
  const rows = (await a.web.send('history?kind=care')).body.items;
  assert.deepEqual(
    rows.map((row) => row.timer.state),
    ['cancelled', 'completed'],
  );
  assert.equal(rows[1].value.notes, 'My own review');
  assert.equal(rows[1].value.helped, -1);
  await peer.close();
  await owner.close();
});

test('protect a care note against another revision. Show an urgent entry immediately and retire advice', async (t) => {
  const owner = await daily(t),
    { page, click, a, button, db } = owner;
  await start(owner);
  await click('Finish early');
  const id = read(db).session_id;
  const notes = page.getByLabel('Notes, if you like');
  await notes.fill('Unsent review');
  const peer = a.client('android');
  assert.equal(
    (
      await peer.send('history/care/' + id, {
        method: 'PATCH',
        headers: { 'if-match': '"1"' },
        body: { notes: 'Previously written' },
      })
    ).status,
    200,
  );
  await page.getByText('Previously written', { exact: true }).waitFor();
  assert.ok(await button('Save feedback').isDisabled());
  assert.equal(await notes.inputValue(), 'Unsent review');
  await click('Use saved notes');
  assert.equal(await notes.inputValue(), 'Previously written');
  await notes.fill('I have chest pain');
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/relief/sessions'));
  await click('Save feedback');
  await page.getByText('Please get urgent help now').first().waitFor();
  assert.equal(await page.getByRole('timer').count(), 0);
  assert.equal((await saved).status(), 200);
  assert.equal(read(db).state, 'completed');
  const current = (await peer.send('state')).body;
  assert.equal(current.activeCare, null);
  assert.ok(current.safetyNotice);
  assert.deepEqual(current.care, []);
  await owner.close();
});

test('pending screening keeps safe activities available without recording a stale cycle phase or missing urgent feedback', async (t) => {
  const owner = await isolatedInstall(t, 'android', { goal: 'cycle' });
  const { a, app, button, click, page } = owner;
  const day = (await a.web.send('state')).body.date;
  assert.equal(
    (await a.web.captured('periods', { start_date: day, flow_intensity: 'light' })).status,
    200,
  );
  await page.reload();
  await page.locator('.ring-number').filter({ hasText: '1' }).waitFor();
  await page.route('**/api/logs', (r) => r.abort('connectionfailed'));
  await click('Quick check-in');
  await page.locator('select[name=pregnancy_context]').selectOption('uncertain');
  await click('Save check-in');
  await click('Done');
  await page.getByText('1 pending · Waiting for connection').waitFor();
  const form = page.waitForResponse((r) => r.url().endsWith('/api/relief/sessions'));
  await start(owner);
  const first = await (await form).json();
  assert.equal(first.session.phase_or_trimester, 'cycle');
  assert.equal(await page.getByText(/for your current tracking stage/).count(), 0);
  assert.equal(await page.getByText('A warm wrap for cramps', { exact: true }).count(), 0);
  assert.ok(await button('Pause timer').isEnabled());
  await click('Finish early');
  await page.getByLabel('Notes, if you like').fill('I am spotting');
  const written = page.waitForResponse((r) => r.url().endsWith('/api/relief/sessions'));
  await click('Save feedback');
  await page.getByText('Please get urgent help now', { exact: true }).first().waitFor();
  const saved = await (await written).json();
  assert.equal(saved.safety.level, 'urgent');
  assert.equal(saved.safety.guidance, 'maternity');
  assert.equal(saved.memoryStatus, 'off');
  const other = (await a.web.send('state')).body;
  assert.equal(other.safetyNotice.action, 'maternity');
  assert.equal(other.episode, null);
  assert.equal(other.todayLog, null);
  assert.equal(other.recentSessions.filter((r) => !!r.completed_at).length, 1);
  assert.equal(other.recentSessions[0].phase_or_trimester, 'cycle');
  assert.equal(JSON.parse(app.file).items.length, 1);
  assert.deepEqual(app.errors, []);
});
