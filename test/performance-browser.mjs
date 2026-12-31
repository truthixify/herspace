import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unlinkSync } from 'node:fs';
import { attachModel, select } from './model-harness.mjs';
import { holdControl } from './speech-harness.mjs';
import { addDays } from '../src/domain/dates.ts';
import { daily } from './daily-harness.mjs';
import { isolatedInstall } from './installed-harness.mjs';

function distribution(t, label, trials, budget) {
  assert.equal(trials.length, 20);
  const sorted = [...trials].sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  const missed = trials.filter((value) => value > budget).length;
  t.diagnostic(
    label +
      ' ms=' +
      JSON.stringify(trials.map(Math.ceil)) +
      ' p95=' +
      Math.ceil(p95) +
      ' overBudget=' +
      missed,
  );
  assert.ok(p95 <= budget, label + ' exceeded ' + budget + ' ms at p95');
}

async function measureFeedback(page, button, stage) {
  await button.evaluate((target, stage) => {
    const reply = stage === 'reply';
    const root = target.closest(reply ? '.friend-screen' : 'dialog');
    const zone = reply ? root.querySelector('.thread') : target.closest('.sheet-body');
    target.addEventListener(
      'click',
      (event) => {
        const start = event.timeStamp;
        window.feedbackFrame = new Promise((resolve) => {
          function sample() {
            const elapsed = performance.now() - start;
            const node =
              stage === 'pending'
                ? root.querySelector('button[disabled][aria-busy="true"]')
                : zone.querySelector('[role="status"]');
            const label = reply
              ? 'Homegirl is replying'
              : stage === 'pending'
                ? 'Saving'
                : 'Saved on this phone';
            if (node?.textContent.includes(label) && node.checkVisibility()) {
              const rect = node.getBoundingClientRect();
              const clip = zone.getBoundingClientRect();
              if (
                rect.width > 0 &&
                rect.height > 0 &&
                rect.top >= Math.max(0, clip.top) &&
                rect.bottom <= Math.min(clip.bottom, innerHeight)
              ) {
                resolve(elapsed);
                return;
              }
            }
            if (elapsed > 2500 || !root.isConnected) resolve(null);
            else requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        });
      },
      { capture: true, once: true },
    );
  }, stage);
  await button.click();
  const elapsed = await page.evaluate(() => window.feedbackFrame);
  assert.ok(
    Number.isFinite(elapsed),
    'Expected visible ' + stage + ' feedback for the current action',
  );
  return elapsed;
}

async function checkIn(view, stage) {
  const { page, click, button } = view;
  await click('Quick check-in');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  await sheet.getByText('Calm', { exact: true }).click();
  const elapsed = await measureFeedback(page, button('Save check-in'), stage);
  await click('Done');
  return elapsed;
}

test('a year of saved entries and a constrained connection retain visible save progress and one receipt per action', async (t) => {
  const view = await daily(t);
  const { page, context, a, db, setup, close } = view;
  const history = 365;
  for (let offset = history; offset > 0; offset--) {
    const day = addDays(setup.date, -offset);
    const result = await a.web.captured('logs', {
      occurredAt: day + 'T12:00:00.000Z',
      log_date: day,
      energy_level: 3,
    });
    assert.equal(result.status, 200, 'Historical write ' + offset);
  }
  const count = db.prepare(
    "SELECT count(*) AS total, count(DISTINCT event_id) AS uniqueEvents FROM write_receipts WHERE operation='log'",
  );
  assert.equal(count.get().total, history);
  await page.reload();
  await view.button('Quick check-in').waitFor();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 2050,
    downloadThroughput: 128 * 1024,
    uploadThroughput: 32 * 1024,
  });
  const trials = [];
  const calls = [];
  page.on('requestfinished', (request) => {
    if (request.url().endsWith('/api/logs')) calls.push(request.timing().responseEnd);
  });
  for (let i = 1; i <= 20; i++) {
    trials.push(await checkIn(view, 'pending'));
    const received = count.get();
    assert.equal(received.total, history + i);
    assert.equal(received.uniqueEvents, received.total);
  }
  assert.equal(calls.length, 20);
  assert.ok(
    calls.every((ms) => ms >= 2000),
    'Every response must actually take at least two seconds',
  );
  distribution(t, 'Chrome 375×812 · delayed save progress', trials, 2000);
  await cdp.detach();
  await close();
});

for (const platform of ['ios', 'android']) {
  test(
    platform + ' browser bridge confirms each queued entry inside the sheet without reconnecting',
    async (t) => {
      const view = await isolatedInstall(t, platform);
      const { app, page, click, button } = view;
      app.offline = true;
      await page.reload();
      await click('Unlock offline entries');
      const trials = [];
      for (let i = 1; i <= 20; i++) {
        trials.push(await checkIn(view, 'queued'));
        const items = JSON.parse(app.file).items;
        assert.equal(items.length, i);
        assert.equal(new Set(items.map((item) => item.clientEventId)).size, i);
      }
      await page.reload();
      await button('Quick check-in').waitFor();
      assert.equal(JSON.parse(app.file).items.length, 20);
      assert.deepEqual(app.posts, []);
      assert.deepEqual(app.errors, []);
      distribution(
        t,
        'Chrome 375×812 · isolated ' + platform + ' bridge, queued confirmation',
        trials,
        1000,
      );
    },
  );
}

test('a waiting provider leaves visible progress and help reachable as the conversation grows', async (t) => {
  const {
    page,
    click,
    button,
    close,
    prepared: model,
  } = await daily(t, undefined, { width: 320, height: 690 }, ({ s, a }) =>
    attachModel(t, s, a, 'openai'),
  );
  const { wait, proceed } = holdControl(model.a, model.p);
  const progress = page.getByRole('status').filter({ hasText: 'Homegirl is replying' });
  const trials = [];
  await click('Homegirl');
  for (let i = 0; i < 20; i++) {
    if (i === 10) await click('Use evening dark theme');
    model.answer(select('calendar', 'listen'), {}, { hold: true });
    await page.getByLabel('Your message').fill('Where am I in my cycle?');
    let response;
    try {
      trials.push(await measureFeedback(page, button('Send message'), 'reply'));
      await wait(model.path, i);
      assert.equal(await progress.isVisible(), true);
      assert.equal(await button('Send message').isEnabled(), false);
      if (i === 0 || i === 10) {
        await button('Get urgent help').first().press('Enter');
        const guide = page.getByRole('dialog', { name: 'Get urgent help' });
        await guide.getByRole('alert').waitFor();
        await page.keyboard.press('Escape');
        await guide.waitFor({ state: 'detached' });
        assert.equal(await progress.isVisible(), true);
      }
      response = page.waitForResponse((r) => r.url().endsWith('/api/companion/chat'));
    } finally {
      proceed();
    }
    const received = await response;
    assert.equal(received.status(), 200);
    assert.equal((await received.json()).assistance.kind, 'assisted');
    await progress.waitFor({ state: 'hidden' });
    unlinkSync(model.a.service.env.HERSPACE_DB_PATH + '.proceed');
  }
  assert.equal(model.calls().filter((r) => r.path === model.path).length, 20);
  distribution(t, 'Chrome 320×690 · delayed connector, visible reply status', trials, 2000);
  await close();
});
