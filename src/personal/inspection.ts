import { journey, journeyFor, modelName } from '../qualification/journey.js';
import { observationLife, startObservations } from '../qualification/activity.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Config } from '../config.js';
import { spriteGateway } from '../config.js';
import { auditSpriteEnvironment } from '../connectors/telemetry.js';
import { stamp } from '../connectors/assignment.js';
import { consentPurpose, type ConsentLedger } from '../domain/consent.js';
import { safetyVersion } from '../domain/safety-rules.js';
import { HTTPError } from '../server/http.js';
import { transaction } from '../storage/db.js';
import { ownerSchema } from '../storage/version.js';
import type { OwnerAuthority } from './authority.js';
import { verifyBinding, type Binding } from './store.js';

const boot = randomUUID();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const state = z.strictObject({
  purpose: consentPurpose,
  availability: z.enum(['unavailable', 'configured', 'degraded']),
  permission: z.enum(['allowed', 'review', 'undecided', 'declined', 'withdrawn']),
  enabled: z.boolean(),
  version: z.int().positive(),
});
const n = z.int().nonnegative();
const model = modelName;
export const inspection = z.strictObject({
  version: z.literal(1),
  mode: z.literal('live'),
  observed: z.iso.datetime(),
  binding: digest,
  build: digest,
  schema: z.literal(ownerSchema),
  rules: z.literal(safetyVersion),
  zeroKeysVerified: z.literal(true),
  gateway: z.literal('internal'),
  runtime: digest.nullable(),
  designated: z.boolean(),
  storage: z.strictObject({
    integrity: z.literal(true),
    volume: z.boolean(),
    independent: z.literal(true),
  }),
  processorReceipt: digest.nullable(),
  provider: model.nullable(),
  grants: z
    .array(state)
    .length(consentPurpose.options.length)
    .refine((rows) => rows.every((r, i) => r.purpose === consentPurpose.options[i]))
    .nullable(),
  window: z
    .strictObject({
      receipt: digest,
      journey,
      started: z.iso.datetime(),
      differentProcess: z.boolean(),
      sameBuild: z.boolean(),
      requests: z
        .array(
          z.strictObject({
            purpose: consentPurpose,
            stage: z.enum(['sending', 'response', 'unknown', 'refused', 'failed']),
            count: n.positive(),
          }),
        )
        .max(35),
      observations: z.strictObject({
        preparedWakes: n,
        auditMatches: n,
        boxImports: n,
        boxPairs: n,
        voiceInputs: n,
        speechOutputs: n,
        indexed: n,
        recalled: n,
        removed: n,
        openai: n,
        anthropic: n,
        'google-gemini': n,
        openrouter: n,
      }),
    })
    .nullable(),
});
export type Inspection = z.infer<typeof inspection>;
const active = z.strictObject({ action: z.enum(['begin', 'clear']), run: z.uuid() });
const unavailable = () => new HTTPError(409, 'The approved observation window is unavailable.');
function inspectWindow(db: DatabaseSync, run: string, build: string, now: number) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='qualification_window'",
      )
      .get()
  )
    return null;
  const found = db.prepare('SELECT * FROM qualification_window WHERE id=1 AND receipt=?').get(run);
  if (!found) return null;
  const started = z.iso.datetime().parse(found.started);
  if (Date.parse(started) > now || Date.parse(started) + observationLife < now) throw unavailable();
  const count = (sql: string) => Number(db.prepare(sql).get(started)?.n);
  const models = (provider: z.infer<typeof model>) =>
    Number(
      db
        .prepare(
          `SELECT count(*) n FROM conversation_choices c JOIN turn_reviews r USING(conversation_id,profile_id)
    WHERE r.assessed_at>=? AND c.response_digest IS NOT NULL AND json_extract(c.outcome,'$.kind')='assisted'
      AND json_extract(c.outcome,'$.provider')=? AND r.stage IN('original','answered')`,
        )
        .get(started, provider)?.n,
    );
  return {
    receipt: run,
    journey: journeyFor(db, run, started),
    started,
    differentProcess: found.boot !== boot,
    sameBuild: found.build === build,
    requests: db
      .prepare(
        `SELECT purpose,outcome stage,count(*) count FROM provider_requests WHERE started>=? GROUP BY purpose,outcome ORDER BY purpose,outcome`,
      )
      .all(started),
    observations: {
      preparedWakes: Number(
        db
          .prepare(
            "SELECT count(*) n FROM wake_runs WHERE observed>=? AND state='prepared' AND prepared>0",
          )
          .get(Date.parse(started))?.n,
      ),
      auditMatches: count(
        "SELECT count(*) n FROM audit_events WHERE occurred_at>=? AND status='confirmed' AND provider_digest IS NOT NULL AND confirmed_at IS NOT NULL",
      ),
      boxImports: count(
        'SELECT count(*) n FROM box_sources WHERE captured_at>=? AND superseded_at IS NULL',
      ),
      boxPairs:
        count(`SELECT count(*) n FROM (SELECT source_id FROM box_brief_parts WHERE verified_at IS NOT NULL AND sent_at>=?
        GROUP BY source_id,account,folder HAVING count(DISTINCT part)=2 AND count(DISTINCT file_id)=2)`),
      voiceInputs: count(
        "SELECT count(DISTINCT listen_digest) n FROM turn_reviews r JOIN conversations c ON c.id=r.conversation_id WHERE c.created_at>=? AND c.input_mode='voice'",
      ),
      speechOutputs: count(
        "SELECT count(DISTINCT speech_digest) n FROM turn_reviews WHERE assessed_at>=? AND stage IN('original','answered')",
      ),
      indexed: count(
        'SELECT count(*) n FROM memory_copies WHERE sent_at>=? AND confirmed_at IS NOT NULL',
      ),
      recalled: count(
        'SELECT count(*) n FROM memory_copies WHERE retrieved_at>=? AND confirmed_at IS NOT NULL',
      ),
      removed: count('SELECT count(*) n FROM memory_copies WHERE removed_at>=?'),
      openai: models('openai'),
      anthropic: models('anthropic'),
      'google-gemini': models('google-gemini'),
      openrouter: models('openrouter'),
    },
  };
}
export function inspectOwner(
  db: DatabaseSync,
  binding: Binding,
  config: Config,
  env: NodeJS.ProcessEnv,
  gate: OwnerAuthority,
  consent: ConsentLedger,
  reference: unknown,
  change?: unknown,
) {
  const run = z.uuid().parse(reference);
  const key = stamp([run, binding.environment]);
  const designated = env.HERSPACE_QUALIFICATION_ENVIRONMENT === binding.environment;
  const audit = auditSpriteEnvironment(env, config);
  const build = createHash('sha256')
    .update(readFileSync(new URL(import.meta.url)))
    .digest('hex');
  const now = Date.now();
  const read = () => {
    verifyBinding(db, binding);
    if (
      !gate.active() ||
      !audit.zeroKeysVerified ||
      audit.mode !== 'live' ||
      audit.gatewayBaseUrl !== spriteGateway ||
      db.prepare('PRAGMA main.quick_check').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA rights.quick_check').get()?.quick_check !== 'ok' ||
      !db
        .prepare(
          'SELECT 1 FROM rights.protection_identity JOIN main.applied_protections USING(id,generation,revision) WHERE id=1 AND owner=? AND environment=?',
        )
        .get(binding.owner, binding.environment) ||
      db.prepare("SELECT 1 FROM connector_traces WHERE outcome NOT IN('ok','error')").get()
    )
      throw unavailable();
    if (change !== undefined) {
      const action = active.parse(change);
      if (!designated || action.run !== run) throw unavailable();
      db.exec(
        'CREATE TABLE IF NOT EXISTS main.qualification_window(id INTEGER PRIMARY KEY CHECK(id=1),receipt TEXT UNIQUE NOT NULL,started TEXT NOT NULL,boot TEXT NOT NULL,build TEXT NOT NULL) STRICT',
      );
      if (action.action === 'begin') {
        db.prepare('DELETE FROM qualification_window WHERE started<?').run(
          new Date(now - observationLife).toISOString(),
        );
        const inserted = db
          .prepare('INSERT OR IGNORE INTO qualification_window VALUES(1,?,?,?,?)')
          .run(key, new Date(now).toISOString(), boot, build);
        if (inserted.changes) startObservations(db, key);
        if (
          !db
            .prepare('SELECT 1 FROM qualification_window WHERE receipt=? AND build=?')
            .get(key, build)
        )
          throw unavailable();
      } else if (!db.prepare('DELETE FROM qualification_window WHERE receipt=?').run(key).changes)
        throw unavailable();
    }
    return inspection.parse({
      version: 1,
      mode: audit.mode,
      observed: new Date(now).toISOString(),
      binding: stamp([binding.owner, binding.environment, run]),
      build,
      schema: db.prepare('PRAGMA user_version').get()?.user_version,
      rules: safetyVersion,
      zeroKeysVerified: audit.zeroKeysVerified,
      gateway: 'internal',
      runtime:
        env.SPRITE_ID && env.SPRITE_NAME ? stamp([env.SPRITE_ID, env.SPRITE_NAME, run]) : null,
      designated,
      storage: {
        integrity: true,
        volume: config.HERSPACE_DB_PATH === '/data/herspace.db',
        independent: true,
      },
      processorReceipt: designated ? (gate.connections.current ?? null) : null,
      provider: designated && gate.providers?.llm ? config.HERSPACE_LLM_PROVIDER : null,
      grants: designated
        ? consent.list().map(({ purpose, availability, permission, enabled, version }) => ({
            purpose,
            availability,
            permission,
            enabled,
            version,
          }))
        : null,
      window: designated ? inspectWindow(db, key, build, now) : null,
    });
  };
  if (change !== undefined) return transaction(db, read);
  db.exec('BEGIN');
  try {
    return read();
  } finally {
    db.exec('ROLLBACK');
  }
}
