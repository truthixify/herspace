import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveStart, checkMonth } from '../scripts/managed-budget.mjs';

test('a stopped private host keeps its debited starts and refuses a larger allowance', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'isolated-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'starts.sqlite');
  const end = Date.now() + 300000;
  assert.equal(reserveStart(path, '2', end), true);
  assert.equal(reserveStart(path, 200, end), false);
  assert.equal(reserveStart(path, 2, end), true);
  assert.equal(reserveStart(path, 2, end), false);
  assert.equal(reserveStart(path, '2', Date.now() - 1), false);
});

test('a month rollover cannot reuse the previous allowance, a stale estimate or a different assignment', async () => {
  const name = 'hs-' + 'd'.repeat(32);
  const policy = { name, months: { '2026-12': 16, '2027-01': 4 }, margin: 3 };
  const env = {
    HERSPACE_MONTHLY_ALLOWANCE: JSON.stringify(policy),
    HERSPACE_OWNER_RESERVE_CENTS: '23',
    HERSPACE_SPRITE_MONTHLY_CENTS: '23',
    HERSPACE_SPRITES_ORG: 'isolated',
    SPRITES_PROVISION_TOKEN: 'isolated',
  };
  const check = (now, spent, at = now, org = 'isolated') =>
    checkMonth(
      env,
      async (url, opts) => {
        assert.equal(url, 'https://api.sprites.dev/v1/sprites/' + name);
        assert.equal(opts.redirect, 'error');
        return Response.json({
          name,
          organization: org,
          url_settings: { auth: 'sprite', private_access: 'admins' },
          config: { auto_idle: 'suspend', max_cpus: 1, max_ram_gb: 1 },
          spend_limit: {
            amount_cents: 23,
            month_spend_cents: spent,
            reached: false,
            spend_estimated_at: new Date(at).toISOString(),
          },
        });
      },
      now,
    );
  const first = Date.parse('2027-01-01T00:00:01Z');
  assert.equal(await check(first - 2000, 15), 16);
  assert.equal(await check(first - 2000, 16), false);
  assert.equal(await check(first, 0, first - 2000), false);
  assert.equal(await check(first, 0), 4);
  assert.equal(await check(first, 4), false);
  assert.equal(await check(first + 800000, 1, first), false);
  assert.equal(await check(first, 1, first, 'different'), false);
  env.HERSPACE_MONTHLY_ALLOWANCE = JSON.stringify({ ...policy, margin: 4 });
  assert.equal(await check(first, 1), false);
});
