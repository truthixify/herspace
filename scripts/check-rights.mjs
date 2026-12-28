import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { accountPage, withAccountService } from './check-access.mjs';

export async function checkRights(browser, directory) {
  for (const theme of ['light', 'dark']) {
    let attempts = 0;
    let now = Date.now();
    await withAccountService(
      directory,
      'privacy-' + theme,
      async (base) => {
        const c = await accountPage(browser, base, theme);
        const { page, click, visible, button, account, capture, paths } = c;
        const identity = (id = 'iris') => page.getByLabel('Fictional identity').selectOption(id);
        const receipt = () => page.locator('.reference span').first().innerText();
        async function save(text, shared) {
          await click('Quick check-in');
          await page.getByText('Calm', { exact: true }).click();
          await page.getByLabel('Notes', { exact: true }).fill(text);
          const result = page.waitForResponse((r) => r.url().endsWith('/api/logs'));
          await click('Save check-in');
          await click('Done');
          assert.equal((await (await result).json()).memorySynced, shared);
        }
        const purpose = async (title) => {
          await account();
          await click('Sharing choices');
          await page.locator('.rights-menu button', { hasText: title }).click();
        };
        const decide = async (purpose, allow) => {
          const result = page.waitForResponse((r) => r.url().endsWith('/api/consents/' + purpose));
          await click(allow ? 'Allow this use' : 'Disconnect Pinecone');
          const res = await result;
          assert.deepEqual(res.request().postDataJSON(), { version: 1, granted: allow });
          assert.deepEqual(
            (await res.json()).consents.filter((c) => c.enabled).map((c) => c.purpose),
            allow ? [purpose] : [],
          );
          await page.getByText(/Sharing turned/).waitFor();
        };
        await c.pair();
        await save('Local only', false);
        await purpose('Recall past patterns');
        await visible(
          'Dates, new check-in values, care outcomes, selected topic words from notes and conversations, and search text.',
        );
        await capture(directory, 'sharing-' + theme);
        await decide('memory', true);
        await click('Close');
        await save('Fictional memory', true);
        await purpose('Recall past patterns');
        await decide('memory', false);
        await click('Close');
        await save('After withdrawal', false);
        await account();
        await click('Sharing choices');
        await click('Remove past memory copies');
        await page.getByLabel('I authorize removal').check();
        await identity();
        await click('Verify and remove copies');
        await page.getByText(/Cleanup is blocked/).waitFor();
        const cleanup = await receipt();
        assert.equal(attempts, 1);
        await identity();
        await page.getByLabel(/Authorize memory cleanup/).check();
        await click('Verify and retry');
        await page.getByText(/No external deletion was verified/).waitFor();
        assert.equal(await receipt(), cleanup);
        assert.equal(attempts, 2);
        await click('Done');
        await click('Close');
        await purpose('Store and sync reports');
        await decide('box', true);
        await click('Close');
        await click('Vault');
        await click('Sync from Box');
        await visible('Checked 1 document in preview.');
        const name = await page
          .locator('button.open-record span')
          .first()
          .evaluate((n) => n.firstChild.textContent);
        await account();
        await click('Export my history');
        await page.getByLabel('File format').selectOption('json');
        await identity('june');
        await click('Verify and prepare export');
        await page.locator('dialog [role=alert]').waitFor();
        await click('Back to account');
        await click('Get help');
        assert.match(await receipt(), /^[a-f0-9-]{36}$/);
        await click('Back to account');
        await click('Export my history');
        await page.getByLabel('File format').selectOption('json');
        await identity();
        await click('Verify and prepare export');
        const file = page.waitForEvent('download');
        await click('Download JSON');
        const download = await file;
        assert.equal(download.suggestedFilename(), 'herspace-history.json');
        assert.equal(JSON.parse(await readFile(await download.path(), 'utf8')).check_ins.length, 3);
        await click('Back to account');
        await click('Box files & downloads');
        await page.locator('.copy-row', { hasText: name }).waitFor();
        await page.locator('.copy-row', { hasText: 'JSON · Sent' }).waitFor();
        await click('Back to account');
        await click('Remove an entry');
        await page.locator('.rights-menu button', { hasText: 'After withdrawal' }).click();
        await click('Cancel');
        await page.locator('.rights-menu button', { hasText: 'After withdrawal' }).click();
        await click('Confirm entry removal');
        await page.getByText(/Removed from active storage/).waitFor();
        await click('Done');
        await click('Close my account');
        await capture(directory, 'closure-' + theme);
        await click('Cancel');
        assert.ok(!paths.includes('account/closure'));
        await click('Export my history');
        await identity();
        await click('Verify and prepare export');
        await button('Download text').waitFor();
        for (const hours of [11, 11, 3]) {
          now += hours * 3600000;
          assert.equal(
            await page.evaluate(async () => {
              const session = await (await fetch('/api/session')).json();
              return (
                await fetch('/api/session/refresh', {
                  method: 'POST',
                  headers: {
                    'X-HerSpace-Scope': session.scope,
                    'X-HerSpace-Device': session.deviceId,
                    'X-HerSpace-Request': '1',
                    'Content-Type': 'application/json',
                  },
                  body: '{}',
                })
              ).status;
            }),
            200,
          );
        }
        await click('Download text');
        await page.getByText(/This download has expired/).waitFor();
        await click('Back to account');
        await click('Close my account');
        await page.getByLabel('I understand that closing is permanent').check();
        await identity();
        if (theme === 'dark')
          await page.route('**/api/account/closure', async (route) => {
            const response = await route.fetch();
            assert.equal(response.status(), 200);
            await route.abort();
          });
        await click('Verify and close account');
        if (theme === 'dark') {
          await page.getByText(/closing response was interrupted/).waitFor();
          assert.match(await page.getByLabel('Receipt ID').inputValue(), /^[a-f0-9-]{36}$/);
        } else await visible('Account closed. Access has ended on all devices.');
        await identity();
        await click('Verify and check status');
        await visible('Status checked after verification');
        await page.getByText(/Removed from active storage/).waitFor();
        await capture(directory, 'receipt-' + theme);
        const id = await receipt();
        await page.reload();
        await click('Check removal status');
        await page.getByLabel('Receipt ID').fill(id);
        await identity('june');
        await click('Verify and check status');
        await page.locator('[role=alert]').waitFor();
        assert.equal(await page.locator('.status-receipt').count(), 0);
        await identity();
        await click('Verify and check status');
        await visible('Status checked after verification');
        assert.equal(await receipt(), id);
        await click('Done');
        await button('Start privately').waitFor();
        await c.close();
        console.log(
          'Passed sharing scope, withdrawal, files, expiration, entry removal, closure and verified receipt · ' +
            theme,
        );
      },
      {
        clock: () => new Date(now),
        cleanup: async () => (++attempts === 1 ? 'blocked' : 'simulated-removed'),
      },
    );
  }
}
