import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { planner } from './appointments-harness.mjs';
import { isolatedInstall } from './installed-harness.mjs';

const landscape = { width: 1180, height: 820 };
const portrait = { width: 820, height: 1180 };
const narrow = { width: 375, height: 820 };
const checked = ({ status, body }) => {
  assert.equal(status, 200, body.error);
  return body;
};
async function tablet(t, scale = 1) {
  const installed = await isolatedInstall(t, 'ios', { tablet: true, viewport: landscape, scale });
  const { page, a, click } = installed;
  const { plan, pick, post, edit } = await planner(t, installed);
  const visit = checked(
    await a.web.captured(
      'appointments',
      { ...plan, occurredAt: new Date().toISOString() },
      randomUUID(),
    ),
  ).appointment;
  async function add(name, line) {
    const form = new FormData();
    form.append(
      'file',
      new Blob(['Report date: 2026-02-01\n' + line.repeat(70)], { type: 'text/plain' }),
      name,
    );
    const response = new Response(form);
    return checked(
      await a.web.send('vault/local', {
        headers: { 'content-type': response.headers.get('content-type') },
        body: Buffer.from(await response.arrayBuffer()),
      }),
    ).record;
  }
  const first = await add('First report.txt', 'First study notes\n');
  const second = await add('Second report.txt', 'Second study notes\n');
  const choice = await pick(visit);
  const preview = checked(await post(choice));
  const brief = checked(await post(choice, preview.previewId)).record;
  assert.equal(
    checked(await a.web.send('state')).records.find((item) => item.id === brief.id)?.outdated,
    false,
  );
  await page.reload();
  await page.locator('html[data-tablet]').waitFor();
  await click('Vault');
  const dialog = page.getByRole('dialog', { name: 'Compare files' });
  const report = dialog.getByRole('combobox', { name: 'Report' });
  const copy = dialog.getByRole('combobox', { name: 'Visit brief' });
  const reading = dialog.getByRole('region', { name: 'Extracted report text' });
  const notes = dialog.getByRole('region', { name: 'Visit brief text' });
  return { ...installed, dialog, first, second, brief, edit, visit, report, copy, reading, notes };
}

test('tablet Vault keeps both selections and reading position through rotation and split view, with keyboard navigation, help and nested Escape', async (t) => {
  const { page, click, dialog, first, second, brief, report, copy, reading, notes, app } =
    await tablet(t);
  assert.equal(
    await page.locator('.handset').evaluate((node) => node.clientHeight),
    landscape.height,
  );
  const tabs = page.getByRole('navigation', { name: 'Main' });
  assert.deepEqual(await tabs.getByRole('button').allTextContents(), [
    'Today',
    'Homegirl',
    'Care',
    'Vault',
    'Help',
  ]);
  assert.equal(await tabs.getByRole('button', { name: 'Get urgent help' }).count(), 1);
  await page.getByRole('button', { name: /^First report/ }).click();
  await click('Compare with a visit brief');
  await reading.waitFor();
  assert.equal(await report.inputValue(), first.id);
  assert.equal(await copy.inputValue(), '');
  await report.focus();
  await page.keyboard.press('Tab');
  assert.equal(await reading.evaluate((n) => n === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await copy.evaluate((n) => n === document.activeElement), true);
  await copy.selectOption(brief.id);
  await notes.getByText(/How should I record changes/).waitFor();
  await report.selectOption(second.id);
  await reading.getByText(/Second study notes/).waitFor();
  await reading.focus();
  await reading.evaluate((n) => (n.scrollTop = 175));
  for (const viewport of [landscape, portrait, narrow, landscape]) {
    await page.setViewportSize(viewport);
    await auditScreen(page, 'light', 'Compare files ' + viewport.width);
    const left = await report.boundingBox(),
      right = await copy.boundingBox();
    assert.equal(left.y === right.y, viewport !== narrow);
    assert.equal(await reading.evaluate((n) => n.scrollTop), 175);
    assert.equal(await reading.evaluate((n) => n === document.activeElement), true);
    assert.equal(await report.inputValue(), second.id);
    assert.equal(await copy.inputValue(), brief.id);
  }
  assert.equal(await dialog.getByRole('button', { name: 'Get urgent help' }).count(), 0);
  assert.equal(await report.inputValue(), second.id);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(
    await page
      .getByRole('button', { name: 'Compare with a visit brief' })
      .evaluate((n) => n === document.activeElement),
    true,
  );
  await page.getByRole('heading', { name: first.filename }).waitFor();
  await page.keyboard.press('Escape');
  const entry = page.getByRole('button', { name: 'Get urgent help' });
  assert.equal(await entry.count(), 1);
  await entry.click();
  const help = page.getByRole('dialog', { name: 'Get urgent help' });
  await help.getByRole('alert').waitFor();
  await page.keyboard.press('Escape');
  await help.waitFor({ state: 'detached' });
  assert.equal(await entry.evaluate((n) => n === document.activeElement), true);
  assert.deepEqual(app.errors, []);
});

test('a saved brief opens beside an explicitly chosen report, retries failed reads, and stops showing a superseded brief', async (t) => {
  const {
    page,
    click,
    dialog,
    first,
    second,
    brief,
    edit,
    visit,
    report,
    copy,
    reading,
    notes,
    app,
  } = await tablet(t, 1.55);
  {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('html[data-theme="dark"]').waitFor();
  }
  await page.locator('.open-record').filter({ hasText: brief.filename }).click();
  await click('Compare with a report');
  await notes.waitFor();
  assert.equal(await copy.inputValue(), brief.id);
  assert.equal(await report.inputValue(), '');
  await report.selectOption(first.id);
  await reading.getByText(/First study notes/).waitFor();
  await page.route('**/api/vault/records?id=' + second.id, (route) => route.abort('failed'), {
    times: 1,
  });
  await report.selectOption(second.id);
  await dialog.getByRole('alert').waitFor();
  assert.equal(await reading.count(), 0);
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await reading.getByText(/Second study notes/).waitFor();
  await page.setViewportSize(narrow);
  await auditScreen(page, 'dark', 'Split view at larger text');
  checked(await edit(visit, { title: 'Rescheduled appointment' }));
  await dialog.getByText(/no longer current/).waitFor();
  assert.equal(await notes.count(), 0);
  assert.equal(await copy.inputValue(), '');
  assert.equal(await reading.count(), 1);
  assert.deepEqual(app.errors, []);
});
