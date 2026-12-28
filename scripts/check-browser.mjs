import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { loadConfig } from '../dist/config.js';
import { createApp } from '../dist/server/app.js';
import { openDatabase } from '../dist/storage/db.js';
import { sampleRecordPdf } from '../dist/vault/pdf.js';
import { extractText } from 'unpdf';
import { readFile } from 'node:fs/promises';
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
    await page.setViewportSize({ width: 375, height: 812 });
    await click('Vault');
    await click('Pregnancy Mode');
    await click('Edit dates');
    await page.getByText('Due date', { exact: true }).click();
    await page.getByLabel('Estimated due date').fill('2027-05-28');
    await click('Save pregnancy dates');
    await visible(page.getByText('Week 18 · Day 3'));
    await click('Log a kick');
    await visible(page.getByText('1 kick today'));
    await page.reload();
    await visible(page.getByText('Week 18', { exact: true }));
    await click('Care');
    await visible(page.getByText('Side-lying hip release', { exact: true }).first());
    assert.equal(await page.getByText('A warm wrap for cramps').count(), 0);
    assert.equal(await page.getByText('4–7–8 breathing').count(), 0);
    await click('Vault');
    await visible(page.getByText('1 kick today'));
    await click('Edit dates');
    await page.getByText('Last period', { exact: true }).click();
    await page.getByLabel('First day of last period').fill('2026-08-21');
    await click('Save pregnancy dates');
    await visible(page.locator('.segments button[aria-pressed=true]:enabled'));
    assert.equal(store.profiles.get('amara').lmp_date, '2026-08-21');
    assert.equal(store.profiles.get('amara').due_date, null);
    await click('Cycle Mode');
    await visible(page.locator('.segments button[aria-pressed=true]', { hasText: 'Cycle Mode' }));
    await page.reload();
    await visible(page.getByText('Day 2', { exact: true }));
    await click('Vault');
    await click('Sync from Box');
    await visible(page.getByText('Checked 1 document in preview.'));
    await visible(page.locator('li.flag-low', { hasText: 'Ferritin' }));
    const file = page.getByLabel('Choose a lab report');
    await file.evaluate((input) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([new Uint8Array(50 * 1024 * 1024 + 1)], 'oversize.pdf', {
          type: 'application/pdf',
        }),
      );
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await visible(page.getByText(/under 50 MiB/));
    const chooser = page.waitForEvent('filechooser');
    await click('Upload Lab PDF');
    await (
      await chooser
    ).setFiles({
      name: 'Example December lab.pdf',
      mimeType: 'application/pdf',
      buffer: await sampleRecordPdf('lab'),
    });
    const viewer = page.getByRole('dialog');
    await visible(viewer.locator('.record-text'));
    assert.match(await viewer.innerText(), /Ferritin 11 ng.mL · Low/);
    await click('Close');
    await click('Generate Next OB-GYN Visit Brief');
    await visible(viewer.locator('.brief-text'));
    assert.match(await viewer.innerText(), /Box upload simulated/);
    const downloading = page.waitForEvent('download');
    await click('Download one-page PDF');
    const pdf = await downloading;
    assert.match(pdf.suggestedFilename(), /Visit Brief.*pdf/);
    const pages = await extractText(new Uint8Array(await readFile(await pdf.path())));
    assert.equal(pages.totalPages, 1);
    assert.match(pages.text.join(' '), /Ferritin/);
    await click('Close');
    await click('Sync from Box');
    await visible(page.getByText('Checked 3 documents in preview.'));
    await page.reload();
    await click('Vault');
    await page.getByRole('button', { name: /Visit Brief .*pdf/ }).click();
    await visible(viewer.locator('.brief-text', { hasText: 'Record highlights' }));
    await click('Close');
    console.log(
      'Passed mode changes, dates, safe care, movement, PDF upload, sync and brief download',
    );
    await click('Inspect Sprite');
    await visible(viewer.getByText('zeroKeysVerified: true'));
    await visible(viewer.getByText('Local Preview Connectors'));
    assert.ok((await viewer.locator('.runtime').innerText()).includes('preview.db'));
    await viewer.locator('.storage summary').click();
    await visible(viewer.getByText('medical_records', { exact: true }));
    await click('Verify Box Delete Protection');
    await visible(viewer.locator('.guard-trace'));
    const proof = await viewer.locator('.guard-trace').first().innerText();
    assert.match(proof, /Box · DELETE.*403.*preview_mock.*Simulated blocked_by_gateway/s);
    const trace = store.traces.list({ method: 'DELETE' })[0];
    assert.equal(trace.outcome, 'preview_mock');
    assert.equal(trace.status_code, 403);
    assert.equal(trace.provider, 'box');
    await click('Close');
    console.log('Passed runtime details, key-name audit, preview policy check and trace');
    await page.setViewportSize({ width: 1440, height: 900 });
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
