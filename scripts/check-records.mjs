import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extractText } from 'unpdf';
import { accountPage, withAccountService } from './check-access.mjs';
import { renderPdf } from '../dist/development/service/vault/pdf.js';

export async function checkRecords(browser, directory) {
  for (const theme of ['light', 'dark']) {
    await withAccountService(directory, 'review-' + theme, async (base) => {
      const c = await accountPage(browser, base, theme);
      const { account, page, button, click, visible, capture } = c;
      const dialog = page.getByRole('dialog');
      async function grant(title) {
        await account();
        await click('Sharing choices');
        await page.locator('dialog .rights-menu button', { hasText: title }).click();
        await click('Allow this use');
        await page.getByText(/Sharing turned on/).waitFor();
        await click('Close');
      }
      async function generate() {
        await click('Generate Next OB-GYN Visit Brief');
        await dialog.locator('.brief-text').waitFor();
      }
      try {
        await c.pair();
        await click('Vault');
        await generate();
        assert.equal(await button('Save to Box').count(), 0);
        await button('Download one-page PDF').waitFor();
        await click('Close');
        await grant('Store and sync reports');
        await grant('Assist with replies');
        await grant('Use reviewed results in replies');
        await page.getByLabel('Choose a lab report').setInputFiles({
          name: 'Image only.pdf',
          mimeType: 'application/pdf',
          buffer: await renderPdf('Synthetic scan', (doc) =>
            doc.rect(30, 30, 90, 120).fill('#aaaaaa'),
          ),
        });
        await page.getByText(/request a searchable copy/).waitFor();
        await click('Sync from Box');
        await visible('Checked 1 document in preview.');
        await generate();
        assert.doesNotMatch(await dialog.innerText(), /Ferritin|TSH|Hemoglobin/);
        await click('Close');
        const open = () => page.getByRole('button', { name: /November blood panel/ }).click();
        await open();
        await dialog.locator('.finding blockquote', { hasText: /Ferritin.*11 ng\/mL/ }).waitFor();
        const choices = dialog.locator('.finding select[name^="choice"]');
        assert.equal(await choices.count(), 6);
        for (const choice of await choices.all()) await choice.selectOption('exclude');
        await page.getByLabel('Decision for TSH').selectOption('confirm');
        await page.getByLabel('Decision for Ferritin').selectOption('amend');
        await page.getByLabel('Value', { exact: true }).fill('19');
        await page.getByLabel('Report flag').selectOption('high');
        await page.getByLabel(/to use these reviewed results/).check();
        await capture(directory, 'review-' + theme);
        await click('Save review');
        await visible('Review saved. 2 results included.');
        await click('Close');
        await click('Homegirl');
        await page.getByLabel('Your message').fill('What do the labs show?');
        await click('Send message');
        await page.locator('.reply .sources').waitFor();
        const reply = await page.locator('.reply').last().innerText();
        assert.match(reply, /ferritin marked high/);
        assert.match(reply, /November blood panel.pdf · \w+ \d+, \d{4}/);
        await click('Vault');
        await generate();
        const summary = await dialog.innerText();
        assert.match(summary, /Ferritin.*19 ng\/mL/);
        assert.match(summary, /TSH.*2.1/);
        assert.doesNotMatch(summary, /11 ng\/mL|Hemoglobin/);
        await capture(directory, 'local-brief-' + theme);
        const downloaded = page.waitForEvent('download');
        await click('Download one-page PDF');
        const file = await downloaded;
        const bytes = await readFile(await file.path());
        const pdf = await extractText(new Uint8Array(bytes));
        assert.equal(pdf.totalPages, 1);
        assert.match(pdf.text.join(' '), /Ferritin.*19 ng\/mL/);
        assert.doesNotMatch(pdf.text.join(' '), /11 ng\/mL|Hemoglobin/);
        await click('Close');
        await page.getByRole('button', { name: new RegExp(file.suggestedFilename()) }).click();
        await click('Save to Box');
        await click('Cancel');
        let sent;
        await page.route('**/api/vault/visit-brief', async (route) => {
          const body = route.request().postDataJSON();
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const result = await response.json();
          assert.equal(result.destination, 'box');
          assert.equal(result.pdfBase64, bytes.toString('base64'));
          if (!sent) {
            sent = body;
            await route.abort();
          } else {
            assert.deepEqual(sent, body);
            await route.fulfill({ response });
          }
        });
        await click('Save to Box');
        await click('Confirm Box delivery');
        await dialog.getByText(/Verify both files/).waitFor();
        await click('Check and retry Box delivery');
        await click('Confirm Box delivery');
        await dialog.getByText(/Box upload simulated/).waitFor();
        await click('Close');
        await open();
        await page.getByLabel('Decision for Ferritin').selectOption('exclude');
        await click('Save review');
        await visible('Review saved. 1 result included.');
        await click('Close');
        await click('Homegirl');
        await page.getByText(/A source for this reply changed/).waitFor();
        assert.equal(await page.locator('.reply .sources').count(), 0);
        console.log(
          'Passed unreadable scan, reviewed results, dated citations, local PDF, confirmed delivery retry and stale source · ' +
            theme,
        );
      } catch (e) {
        console.error((await page.locator('body').innerText()).slice(-900));
        throw e;
      } finally {
        await c.close();
      }
    });
  }
}
