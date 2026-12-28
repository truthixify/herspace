import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { loadConfig } from '../dist/config.js';
import { createApp } from '../dist/server/app.js';
import { openDatabase } from '../dist/storage/db.js';
import { repositories } from '../dist/storage/repositories.js';

process.env.TZ = 'UTC';
const root = resolve('tmp');
mkdirSync(root, { recursive: true });
const directory = mkdtempSync(join(root, 'chrome-'));
const env = {
  HERSPACE_DB_PATH: join(directory, 'preview.db'),
  HERSPACE_CONNECTOR_MODE: 'preview',
  HERSPACE_DEMO_MODE: 'true',
};
const db = openDatabase(env.HERSPACE_DB_PATH);
const store = repositories(db);
let offset = Date.parse('2026-12-28T09:00:00Z') - Date.now();
const clock = () => new Date(Date.now() + offset);
const app = createApp({ db, env, config: loadConfig(env), clock });
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const base = 'http://127.0.0.1:' + app.server.address().port;
console.log('Preview captures', directory);
const errors = [];
let browser;

function observe(page) {
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  page.on('requestfailed', (request) => {
    const closingStream =
      request.resourceType() === 'eventsource' &&
      request.failure()?.errorText === 'net::ERR_ABORTED';
    if (request.url().startsWith(base + '/api/') && !closingStream) {
      errors.push(request.url() + ' ' + request.failure()?.errorText);
    }
  });
}

async function flow() {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    permissions: ['microphone', 'notifications'],
    timezoneId: 'UTC',
  });
  const page = await context.newPage();
  observe(page);
  page.setDefaultTimeout(5500);
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const click = (name) => button(name).click();
  const visible = (locator) => locator.waitFor({ state: 'visible' });
  const range = async (name, value) => {
    const slider = page.getByRole('slider', { name });
    await slider.press('Home');
    for (let n = 0; n < value; n++) await slider.press('ArrowRight');
    assert.equal(await slider.inputValue(), String(value));
  };
  async function chat(message) {
    const before = await page.locator('.turn').count();
    await page.getByLabel('Your message').fill(message);
    await click('Send message');
    await visible(page.locator('.turn').nth(before));
    await visible(button('Hold to talk or tap to record').and(page.locator(':enabled')));
  }
  await page.addInitScript(() => {
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (...args) {
      const track = this.stream.getAudioTracks()[0];
      document.body.dataset.device = track?.label.toLowerCase().includes('fake')
        ? 'synthetic'
        : 'unexpected';
      document.body.dataset.chunk = 'waiting';
      this.addEventListener('dataavailable', (event) => {
        if (event.data.size > 0) document.body.dataset.chunk = 'ready';
      });
      return start.apply(this, args);
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener(
        'playing',
        () => {
          document.body.dataset.plays = String(Number(document.body.dataset.plays ?? 0) + 1);
        },
        { once: true },
      );
      return play.call(this);
    };
  });
  try {
    await page.goto(base);
    await visible(page.locator('.cycle-ring'));
    await click('Talk to HerSpace');
    await click('Try sample voice');
    const first = page.locator('.turn').first();
    await visible(first.locator('.replay'));
    assert.match(await first.innerText(), /Sample transcript.*lower back cramps/s);
    assert.match(await first.innerText(), /Remembered from \w+ \d+/);
    assert.match(await first.innerText(), /In your vault · November blood panel.pdf/);
    await page.waitForFunction(() => document.body.dataset.plays === '1');
    await click('Replay · silent preview');
    await page.waitForFunction(() => document.body.dataset.plays === '2');
    await click('Mute spoken replies');
    await visible(button('Enable spoken replies'));
    assert.equal(store.profiles.get('amara').voice_enabled, 0);
    await chat('What helped my cramps last time?');
    const text = page.locator('.turn').last();
    assert.match(await text.innerText(), /Remembered from/);
    assert.equal(await text.locator('.replay').count(), 0);
    await click('Enable spoken replies');
    await visible(button('Mute spoken replies'));
    await text.locator('.launch-care').first().click();
    await visible(page.getByRole('dialog'));
    await click('Close');
    await click('Friend');
    const record = button('Hold to talk or tap to record');
    await record.click();
    await visible(button('Stop & send'));
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.signal i')].some((el) => el.style.transform.length > 0),
    );
    assert.equal(await page.locator('body').getAttribute('data-device'), 'synthetic');
    await click('Cancel');
    assert.equal(store.conversations.list({ profile_id: 'amara' }).length, 2);
    await record.click();
    await visible(button('Stop & send'));
    await page.waitForFunction(() => document.body.dataset.chunk === 'ready');
    await click('Stop & send');
    await visible(page.locator('.turn').nth(2));
    await record.hover();
    await page.mouse.down();
    await visible(button('Stop & send'));
    await page.waitForFunction(
      () => document.querySelector('.orb')?.querySelector('.signal i')?.style.transform,
    );
    await page.waitForFunction(() => document.body.dataset.chunk === 'ready');
    await page.mouse.up();
    await visible(page.locator('.turn').nth(3));
    assert.equal(store.conversations.list({ profile_id: 'amara', input_mode: 'voice' }).length, 3);
    console.log('Passed sample, text, mute, replay, cancel, tap and hold-to-talk');
    await click('Care');
    await page.clock.install({ time: clock() });
    const breathing = page.getByRole('button', { name: /4–7–8 breathing/ });
    const initialRank = await breathing.evaluate((button) =>
      [...button.parentElement.children].indexOf(button),
    );
    assert.ok(initialRank > 0);
    await breathing.click();
    await range('Pain before', 8);
    await click('Start timer');
    await visible(page.getByRole('timer'));
    await visible(page.getByText('Breathe in', { exact: true }));
    const advance = async (seconds) => {
      offset += seconds * 1000;
      await page.clock.fastForward(seconds * 1000);
    };
    await advance(5);
    await visible(page.getByText('Pause if easy'));
    await advance(7);
    await visible(page.getByText('Breathe out'));
    await click('Close');
    await click('Today');
    await click('Care');
    await page.getByRole('button', { name: /4–7–8 breathing.*Resume/ }).click();
    await visible(page.getByRole('timer'));
    await advance(66);
    await visible(page.getByText('Breathe naturally'));
    await advance(43);
    await visible(page.getByText(/Time’s up/));
    await range('Pain after', 1);
    await page.getByText('Yes', { exact: true }).click();
    const completion = page.waitForResponse((res) => res.url().endsWith('/api/relief/sessions'));
    await click('Save feedback');
    assert.equal((await (await completion).json()).memorySynced, true);
    await click('Back to Care');
    const saved = store.sessions.list({ profile_id: 'amara', activity_id: 'breathing-478' })[0];
    assert.ok(saved.completed_at);
    assert.deepEqual([saved.pain_before, saved.pain_after, saved.helped], [8, 1, 1]);
    await visible(
      page.locator('.activities button').first().filter({ hasText: '4–7–8 breathing' }),
    );
    await page.reload();
    await click('Care');
    await visible(page.locator('.last-care', { hasText: 'Pain 8/10 → 1/10' }));
    console.log('Passed timer, resumption, feedback, memory write and re-ranking');
    await page.setViewportSize({ width: 1440, height: 900 });
    await click('Simulate Check-In');
    await visible(page.locator('[aria-live="polite"] .toast', { hasText: 'How are you feeling?' }));
    await visible(page.locator('.rail-nudge', { hasText: 'How are you feeling?' }));
    await click('Dismiss notification');
    await click('Browser reminders');
    await visible(page.getByText(/Browser reminders are on/));
    await click('Dismiss notification');
    await page.getByRole('button', { name: /Nadia/ }).click();
    await visible(page.getByText('Week 18', { exact: true }));
    await click('Friend');
    assert.equal(await page.locator('.turn').count(), 0);
    await chat('I am pregnant and bleeding heavily.');
    const emergency = page.getByRole('alert');
    await visible(emergency);
    assert.match(await emergency.innerText(), /OB-GYN.*immediately/);
    assert.equal(await page.locator('.launch-care,.replay,.sources').count(), 0);
    console.log('Passed live event toast, opt-in, profile isolation and urgent response');
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error(errors, await page.locator('body').innerText());
    await page.screenshot({ path: join(directory, 'failure.png') });
    throw error;
  } finally {
    await context.close();
  }
}

try {
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  await flow();
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await app.close();
  db.close();
}
