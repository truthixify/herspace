import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const ceiling = z.coerce.number().int().min(1).max(100000);
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const allowance = z.strictObject({
  name: z.string().regex(/^hs-[a-f0-9]{32}$/),
  months: z.record(period, ceiling),
  margin: ceiling,
});

// Reserve a complete Machine run before opening a socket. A crash cannot refund a run.
export function reserveStart(path, limit, end) {
  const starts = ceiling.parse(limit);
  if (!Number.isSafeInteger(end) || Date.now() >= end) return false;
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS allowance (
        deadline INTEGER PRIMARY KEY, starts INTEGER NOT NULL, ceiling INTEGER NOT NULL
      ) STRICT`);
    const row = db
      .prepare(
        `INSERT INTO allowance VALUES(?,1,?)
      ON CONFLICT(deadline) DO UPDATE SET starts=starts+1
      WHERE starts<ceiling AND excluded.ceiling=ceiling RETURNING starts`,
      )
      .get(end, starts);
    return !!row;
  } finally {
    db.close();
  }
}

export async function checkMonth(env, transport = fetch, now = Date.now()) {
  const policy = allowance.parse(JSON.parse(env.HERSPACE_MONTHLY_ALLOWANCE));
  const reserve = ceiling.parse(env.HERSPACE_OWNER_RESERVE_CENTS);
  const cap = ceiling.parse(env.HERSPACE_SPRITE_MONTHLY_CENTS);
  const month = new Date(now).toISOString().slice(0, 7);
  const max = policy.months[month];
  if (
    !max ||
    !env.SPRITES_PROVISION_TOKEN ||
    !env.HERSPACE_SPRITES_ORG ||
    cap > reserve ||
    Object.values(policy.months).reduce((sum, n) => sum + n, policy.margin) > reserve ||
    max > cap
  )
    return false;
  const reply = await transport('https://api.sprites.dev/v1/sprites/' + policy.name, {
    headers: {
      Authorization: 'Bearer ' + env.SPRITES_PROVISION_TOKEN,
      'Sprites-Api-Version': '2026-12-01',
      Accept: 'application/json',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(7000),
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    return false;
  }
  const item = await reply.json();
  const meter = item?.spend_limit;
  const at = Date.parse(meter?.spend_estimated_at);
  if (
    item.name !== policy.name ||
    item.organization !== env.HERSPACE_SPRITES_ORG ||
    item.url_settings?.auth !== 'sprite' ||
    item.url_settings?.private_access !== 'admins' ||
    item.config?.auto_idle !== 'suspend' ||
    item.config.max_cpus !== 1 ||
    item.config.max_ram_gb !== 1 ||
    meter?.reached !== false ||
    meter.amount_cents !== cap ||
    !Number.isSafeInteger(meter.month_spend_cents) ||
    meter.month_spend_cents < 0 ||
    meter.month_spend_cents >= max ||
    !(at <= now + 5000 && at >= now - 650000) ||
    new Date(at).toISOString().slice(0, 7) !== month
  )
    return false;
  return max;
}
