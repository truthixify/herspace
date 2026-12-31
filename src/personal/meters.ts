import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Trace } from '../storage/repositories.js';
import { transaction } from '../storage/db.js';

const service = z.enum([
  'deepgram-listen',
  'deepgram-speak',
  'openai',
  'openrouter',
  'anthropic',
  'google-gemini',
  'box',
  'workos',
  'pinecone',
  'wake',
  'preparation',
  'provider-job',
]);
type Service = z.infer<typeof service>;
const count = z.int().nonnegative();
export const interval = z
  .strictObject({ from: z.iso.date(), through: z.iso.date() })
  .refine(({ from, through }) => {
    const span = Date.parse(through) - Date.parse(from);
    return span >= 0 && span <= 30 * 86400000 && Date.parse(through) <= Date.now();
  });
export const meterReport = z
  .strictObject({
    interval,
    since: z.iso.datetime(),
    observed: z.iso.datetime(),
    totals: z
      .array(
        z.strictObject({
          service,
          attempts: count,
          retries: count,
          responses: count,
          errors: count,
          measured: count,
          inputTokens: count,
          outputTokens: count,
          audioMillis: count,
          characters: count,
          characterReceipts: count,
        }),
      )
      .max(service.options.length),
  })
  .refine(
    ({ totals }) =>
      new Set(totals.map((t) => t.service)).size === totals.length &&
      totals.every(
        (r) =>
          r.retries <= r.attempts &&
          r.responses <= r.attempts &&
          r.errors <= r.attempts &&
          r.measured <= r.attempts &&
          r.characterReceipts <= r.attempts,
      ),
  );
const metered = new WeakSet<DatabaseSync>();
export function installMeters(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS rights.meter_start (id INTEGER PRIMARY KEY CHECK(id=1),since TEXT NOT NULL) STRICT;
    INSERT OR IGNORE INTO meter_start VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    CREATE TABLE IF NOT EXISTS rights.service_meters(
      day TEXT NOT NULL,service TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,retries INTEGER NOT NULL DEFAULT 0,
      responses INTEGER NOT NULL DEFAULT 0,errors INTEGER NOT NULL DEFAULT 0, measured INTEGER NOT NULL DEFAULT 0,
      inputTokens INTEGER NOT NULL DEFAULT 0,outputTokens INTEGER NOT NULL DEFAULT 0,audioMillis INTEGER NOT NULL DEFAULT 0,
      characters INTEGER NOT NULL DEFAULT 0,characterReceipts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(day,service)
    ) STRICT;
    CREATE TEMP TRIGGER meter_wake AFTER INSERT ON main.wake_runs BEGIN
      INSERT INTO service_meters(day,service,attempts) VALUES(date('now'),'wake',1)
        ON CONFLICT(day,service) DO UPDATE SET attempts=attempts+1;
    END;
    CREATE TEMP TRIGGER meter_wake_result AFTER UPDATE OF state ON main.wake_runs WHEN OLD.state='started' AND NEW.state<>'started' BEGIN
      UPDATE service_meters SET responses=responses+1,errors=errors+(NEW.state IN('interrupted','failed'))
        WHERE day=date(NEW.observed/1000,'unixepoch') AND service='wake';
    END;
    CREATE TEMP TRIGGER meter_preparation AFTER INSERT ON main.preparations WHEN NEW.attempts=1 BEGIN
      INSERT INTO service_meters(day,service,attempts) VALUES(date('now'),'preparation',1)
        ON CONFLICT(day,service) DO UPDATE SET attempts=attempts+1;
    END;`);
  for (const [table, name] of [
    ['provider_jobs', 'provider-job'],
    ['preparations', 'preparation'],
  ]) {
    db.exec(`CREATE TEMP TRIGGER meter_${table} AFTER UPDATE OF attempts ON main.${table} WHEN NEW.attempts=OLD.attempts+1 BEGIN
      INSERT INTO service_meters(day,service,attempts,retries) VALUES(date('now'),'${name}',1,OLD.attempts>0)
        ON CONFLICT(day,service) DO UPDATE SET attempts=attempts+1,retries=retries+excluded.retries;
    END;`);
  }
  metered.add(db);
}

export function usageFor(db: DatabaseSync, input: unknown) {
  const range = interval.parse(input);
  return transaction(db, () =>
    meterReport.parse({
      interval: range,
      since: db.prepare('SELECT since FROM rights.meter_start WHERE id=1').get()?.since,
      observed: new Date().toISOString(),
      totals: db
        .prepare(
          `SELECT service,sum(attempts) attempts,sum(retries) retries,sum(responses) responses,sum(errors) errors,
       sum(measured) measured,sum(inputTokens) inputTokens,sum(outputTokens) outputTokens,sum(audioMillis) audioMillis,
       sum(characters) characters,sum(characterReceipts) characterReceipts
       FROM rights.service_meters WHERE day BETWEEN ? AND ? GROUP BY service ORDER BY service`,
        )
        .all(range.from, range.through),
    }),
  );
}

type Receipt = { db: DatabaseSync; day: string; name: Service };
const receipts = new WeakMap<Response, Receipt>();
export function beginMeter(
  db: DatabaseSync,
  provider: Trace['provider'],
  model: Config['HERSPACE_LLM_PROVIDER'],
  path: string,
) {
  if (!metered.has(db)) return;
  const name =
    provider === 'llm'
      ? model
      : provider === 'deepgram'
        ? path === 'v1/speak'
          ? 'deepgram-speak'
          : 'deepgram-listen'
        : provider;
  const day = new Date().toISOString().slice(0, 10);
  // Record the attempt before network I/O. A crash or missing reply cannot look like zero use.
  db.prepare(
    `INSERT INTO rights.service_meters(day,service,attempts) VALUES(?,?,1)
    ON CONFLICT(day,service) DO UPDATE SET attempts=attempts+1`,
  ).run(day, name);
  return (status: number, delivered?: Response) => {
    db.prepare(
      'UPDATE rights.service_meters SET responses=responses+?,errors=errors+? WHERE day=? AND service=?',
    ).run(Number(status > 0), Number(status < 200 || status >= 300), day, name);
    if (delivered?.ok) receipts.set(delivered, { db, day, name });
  };
}

const unit = count.max(1_000_000_000);
const anthropic = z.object({
  usage: z.object({
    input_tokens: unit,
    output_tokens: unit,
    cache_creation_input_tokens: unit.nullish(),
    cache_read_input_tokens: unit.nullish(),
  }),
});
const google = z.object({
  usageMetadata: z.object({
    promptTokenCount: unit,
    candidatesTokenCount: unit,
    thoughtsTokenCount: unit.optional(),
    toolUsePromptTokenCount: unit.optional(),
  }),
});
const completion = z.object({ usage: z.object({ prompt_tokens: unit, completion_tokens: unit }) });
function tokens(service: Service, value: unknown) {
  if (service === 'anthropic') {
    const u = anthropic.safeParse(value).data?.usage;
    if (u)
      return [
        u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        u.output_tokens,
      ] as const;
  } else if (service === 'google-gemini') {
    const u = google.safeParse(value).data?.usageMetadata;
    if (u)
      return [
        u.promptTokenCount + (u.toolUsePromptTokenCount ?? 0),
        u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0),
      ] as const;
  } else if (service === 'openai' || service === 'openrouter') {
    const u = completion.safeParse(value).data?.usage;
    if (u) return [u.prompt_tokens, u.completion_tokens] as const;
  }
}
export function modelUsage(response: Response, value: unknown) {
  const receipt = receipts.get(response);
  if (!receipt) return;
  receipts.delete(response);
  const { db, name, day } = receipt;
  const amount = tokens(name, value);
  if (amount)
    db.prepare(
      'UPDATE rights.service_meters SET measured=measured+1,inputTokens=inputTokens+?,outputTokens=outputTokens+? WHERE day=? AND service=?',
    ).run(...amount, day, name);
}
export function voiceUsage(response: Response, milliseconds?: number) {
  const receipt = receipts.get(response);
  if (!receipt) return;
  receipts.delete(response);
  const { db, name, day } = receipt;
  const duration = unit.positive().safeParse(milliseconds).data;
  const chars = name === 'deepgram-speak' ? response.headers.get('dg-char-count') : null;
  const amount = chars && /^[1-9]\d{0,8}$/.test(chars) ? Number(chars) : undefined;
  db.prepare(
    'UPDATE rights.service_meters SET measured=measured+?,audioMillis=audioMillis+?,characters=characters+?,characterReceipts=characterReceipts+? WHERE day=? AND service=?',
  ).run(Number(!!duration), duration ?? 0, amount ?? 0, Number(!!amount), day, name);
}
