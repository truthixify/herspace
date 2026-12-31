import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectedFriend } from './friend-harness.mjs';
import { capture, begin, stop } from './voice-harness.mjs';
import { daily } from './daily-harness.mjs';
import { reviewAccount, choices } from './review-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

test('Homegirl keeps an unsent draft across a tap outside and keyboard Escape', async (t) => {
  const { page, click, close } = await daily(t, undefined, { width: 320, height: 568 });
  await click('Homegirl');
  const input = page.getByLabel('Your message');
  const draft = 'What did I save last time?';
  await input.fill(draft);
  assert.deepEqual(
    await page
      .locator('.composer button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
    ['Send message'],
  );
  const geometry = await input.evaluate((field) => ({
    input: field.getBoundingClientRect().width,
    composer: field.form.getBoundingClientRect().width,
    send: field.form.querySelector('button').getBoundingClientRect().right,
    right: field.getBoundingClientRect().right,
  }));
  assert.equal(geometry.input, geometry.composer);
  assert.ok(geometry.send <= geometry.right);
  await page.getByRole('heading', { name: 'Homegirl', exact: true }).click();
  assert.equal(await input.evaluate((field) => field === document.activeElement), false);
  assert.equal(await input.inputValue(), draft);
  await input.focus();
  await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  assert.equal(await input.evaluate((field) => field === document.activeElement), true);
  await input.press('Escape');
  assert.equal(await input.evaluate((field) => field === document.activeElement), false);
  assert.equal(await input.inputValue(), draft);
  assert.equal(await page.locator('.my-message').count(), 0);
  await click('Send message');
  await page.locator('.my-message p').filter({ hasText: draft }).waitFor();
  assert.equal(await page.locator('.my-message').count(), 1);
  await close();
});

test('a retired estimate opens only its original saved message and stays out of Homegirl', async (t) => {
  const { a, setup, page, click, close } = await daily(t);
  const phone = a.client('ios');
  assert.equal(
    (await phone.captured('periods', { start_date: setup.date, flow_intensity: 'light' })).status,
    200,
  );
  await click('Homegirl');
  const question = 'When should my next period start?';
  await page.getByLabel('Your message').fill(question);
  await click('Send message');
  const answer = await page.locator('.reply > p').first().innerText();
  assert.match(answer, /\d{4}-\d\d-\d\d/);
  assert.equal((await phone.captured('pregnancies', {})).status, 200);
  await page.getByText(/This reply used earlier tracking settings/).waitFor();
  assert.equal(await page.getByText(answer, { exact: true }).count(), 0);
  await click('View saved message in History');
  const history = page.getByRole('dialog', { name: 'History' });
  await history.getByText(question, { exact: true }).waitFor();
  await history.getByText(answer, { exact: true }).waitFor();
  await click('Close');
  await click('Homegirl');
  await page.getByText(/This reply used earlier tracking settings/).waitFor();
  assert.equal(await page.getByText(answer, { exact: true }).count(), 0);
  await close();
});

async function speak(v) {
  await v.page.evaluate(() => {
    window.started = 0;
    const play = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      window.started++;
      return play.apply(this, args);
    };
  });
  await v.openMic();
  await v.click('Enable spoken replies');
  await v.button('Mute spoken replies').waitFor();
  await v.click(begin);
  await v.waitForAudio();
  await v.click(stop);
  await v.review();
  await v.click('Send recording');
  await v.button('Replay').waitFor();
  assert.equal(await v.page.evaluate(() => window.started), 1);
  await v.page.getByText(v.question, { exact: true }).waitFor();
  const audio = v.partner.requests().filter((r) => r.path === v.speak);
  assert.equal(audio.length, 1);
  assert.equal(audio[0].body.text, await v.page.locator('.reply > p').innerText());
  await v.cleared();
}

test('a voice question can be edited locally before an explicit request, keeping an unrelated draft and opening the exact new source', async (t) => {
  const v = await connectedFriend(await capture(t));
  const { page, click, button, close } = v;
  await v.outcome();
  const other = await v.outcome('quiet-room', 'For a headache');
  await speak(v);
  const evidence = page.getByRole('group', { name: 'History evidence' });
  await evidence.getByText('Personal memory · Pinecone').waitFor();
  const details = page.locator('.assistance summary');
  assert.equal(await page.getByText(/Assisted by OpenAI/).isVisible(), false);
  await details.click();
  await page.getByText(/Assisted by OpenAI/).waitFor();
  await details.click();
  await page.getByLabel('Your message').fill('A separate note');
  await click('Review message');
  const sheet = page.getByRole('dialog', { name: 'Review message' });
  assert.equal(await sheet.getByLabel('Transcript').inputValue(), v.question);
  await auditScreen(page, 'light', 'Homegirl transcript');
  const revised = 'What helped with my headache before?';
  await sheet.getByLabel('Transcript').fill(revised);
  await click('Save correction');
  await sheet.getByText(/Transcript corrected/).waitFor();
  await click('View earlier transcript');
  await sheet.getByText(v.question, { exact: true }).waitFor();
  assert.equal(v.calls().length, 1);
  assert.equal(v.partner.requests().filter((r) => r.path === v.model).length, 1);
  await sheet.getByRole('button', { name: 'Ask again' }).click();
  await button('Replay').waitFor();
  assert.equal(v.partner.requests().filter((r) => r.path === v.model).length, 2);
  assert.equal(v.calls().length, 1);
  assert.equal(v.stored(), 1);
  assert.equal(await v.page.evaluate(() => window.started), 2);
  assert.equal(await page.getByLabel('Your message').inputValue(), 'A separate note');
  assert.equal(await page.locator('.my-message').count(), 1);
  assert.equal(await page.locator('.my-message p').innerText(), revised);
  assert.equal(
    v.partner
      .requests()
      .filter((r) => r.path === v.speak)
      .at(-1).body.text,
    await page.locator('.reply > p').innerText(),
  );
  await evidence.getByRole('button').click();
  const history = page.getByRole('dialog', { name: 'History' });
  await history.getByText('For a headache', { exact: true }).waitFor();
  await history.getByText(new RegExp('Version ' + other.revision)).waitFor();
  assert.equal(await history.getByText('After cramps').count(), 0);
  await close();
});

test('history can review a transcript and ask again silently, then remove an unsupported reply across refresh', async (t) => {
  const v = await connectedFriend(await capture(t, { width: 320, height: 680 }));
  const { page, click, button, close } = v;
  await v.outcome();
  await speak(v);
  await click('Today');
  await click('Use evening dark theme');
  await click('History');
  await page.getByRole('button', { name: /Conversation ·/ }).click();
  await click('Review message');
  const sheet = page.getByRole('dialog', { name: 'Review message' });
  await auditScreen(page, 'dark', 'History transcript');
  await sheet.getByLabel('Transcript').fill('What helped me with cramps before?');
  await click('Save correction');
  await sheet.getByRole('button', { name: 'Ask again' }).click();
  await page.getByText('Reply saved with this message.').waitFor();
  assert.equal(v.partner.requests().filter((r) => r.path === v.speak).length, 1);
  await click('Review message');
  await click('This reply isn’t supported');
  await click('Mark unsupported and hide reply');
  await sheet.getByText(/You marked this reply unsupported/).waitFor();
  await click('Done');
  await page.reload();
  await click('Homegirl');
  await page.getByText(/You marked this reply unsupported/).waitFor();
  assert.equal(await button('Replay').count(), 0);
  assert.equal(await page.locator('.sources').count(), 0);
  await close();
});

test('a report is only linked and shared at its reviewed revision and withdrawal retires the link', async (t) => {
  const {
    page,
    click,
    prepared: v,
    close,
  } = await daily(t, undefined, undefined, async (x) => {
    const vault = await reviewAccount(t, x);
    await vault.approve('model');
    await vault.approve('document-model');
    return vault;
  });
  await click('Homegirl');
  const question = async (n) => {
    await page.getByLabel('Your message').fill('Can we look at my lab report?');
    await click('Send message');
    await page.locator('.turn .reply').nth(n).waitFor();
  };
  await question(0);
  assert.deepEqual(v.prompts().at(-1).labs, []);
  assert.equal(await page.locator('.sources').count(), 0);
  assert.equal((await v.save(1)).status, 200);
  await question(1);
  assert.deepEqual(v.prompts().at(-1).labs, []);
  const { permissions, extracted } = await v.read();
  const approved = await v.save(
    2,
    { shareWithModel: true, permissions: { model: permissions.model } },
    v.a.client('ios'),
  );
  assert.equal(approved.status, 200, approved.body.error);
  await question(2);
  assert.deepEqual(v.prompts().at(-1).labs, [choices[0].result, extracted[2]]);
  const link = page.getByRole('button', { name: /private-panel\.pdf.*Revision 3/ });
  await link.click();
  await page.getByText(/Extraction 1 · Revision 3/).waitFor();
  assert.equal(await page.getByLabel('Value', { exact: true }).inputValue(), '21.6');
  await click('Close');
  await click('Homegirl');
  await link.waitFor();
  await v.approve('document-model', false);
  await page.getByText(/This report is no longer in use/).waitFor();
  assert.equal(await link.count(), 0);
  await question(3);
  assert.deepEqual(v.prompts().at(-1).labs, []);
  await close();
});

test('an urgent correction shows guidance inside review before saving and cannot be resubmitted', async (t) => {
  const v = await connectedFriend(await capture(t));
  const { page, click, close } = v;
  await speak(v);
  await click('Review message');
  const sheet = page.getByRole('dialog', { name: 'Review message' });
  await sheet.getByLabel('Transcript').fill('I have sudden severe abdominal pain');
  await click('Save correction');
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await sheet.getByText(/Earlier urgent guidance/).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Ask again' }).count(), 0);
  assert.equal(v.calls().length, 1);
  assert.equal(v.partner.requests().filter((r) => r.path === v.speak).length, 1);
  await close();
});

test('a second client retires an open answer while preserving a local edit for comparison', async (t) => {
  const v = await connectedFriend(await capture(t));
  await speak(v);
  const { click, page, close } = v;
  await click('Today');
  await click('History');
  await page.getByRole('button', { name: /Conversation ·/ }).click();
  await click('Review message');
  const box = page.getByLabel('Transcript', { exact: true });
  await box.fill('Review a different note.');
  const { id } = v.db.prepare('SELECT id FROM conversations').get();
  assert.equal((await v.correct(id, 1, 'A new note.')).status, 200);
  await page.getByText(/This message changed on another device/).waitFor();
  assert.ok(await v.button('Save correction').isDisabled());
  assert.equal(await box.inputValue(), 'Review a different note.');
  await click('Done');
  await click('Review message');
  assert.equal(await box.inputValue(), 'A new note.');
  assert.equal(v.calls().length, 1);
  await close();
});
