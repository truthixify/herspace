import { changedTerms, disclosureHistory, savedTerms } from '../storage/disclosures.js';
import { retireReports } from '../storage/turns.js';
import { retireAnswers } from '../storage/citations.js';
import { invalidatePatterns } from '../storage/patterns.js';
import { openNotice } from '../storage/notices.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { digest, type PersonalGate } from '../access/sessions.js';
import { connectorIds } from '../connectors/telemetry.js';
import type { Config } from '../config.js';
import type { Trace } from '../storage/repositories.js';
import { beginExchange, serviceActivity, operationDetails } from '../storage/operations.js';
import { transaction } from '../storage/db.js';

export const consentPurpose = z.enum([
  'box',
  'voice',
  'memory',
  'model',
  'document-memory',
  'document-model',
  'audit',
]);
export type Purpose = z.infer<typeof consentPurpose>;
type Provider = Trace['provider'];
const operation: Record<Provider, Purpose> = {
  box: 'box',
  deepgram: 'voice',
  pinecone: 'memory',
  llm: 'model',
  workos: 'audit',
};
const policies: Record<
  Purpose,
  { provider: Provider; title: string; fields: string; decline: string; requires?: Purpose }
> = {
  box: {
    provider: 'box',
    title: 'Store and sync reports',
    fields:
      'Selected files, filenames and confirmed visit briefs. The Box root_readwrite grant covers more than the HerSpace folders used here.',
    decline: 'Keep existing records here. New Box transfers stop.',
  },
  voice: {
    provider: 'deepgram',
    title: 'Use voice',
    fields: 'Submitted audio for transcription and permitted reply text for playback.',
    decline: 'Use text and structured check-ins.',
  },
  memory: {
    provider: 'pinecone',
    title: 'Recall past patterns',
    fields:
      'Dates, new check-in values, care outcomes, selected topic words from notes and conversations, and search text.',
    decline: 'Continue with local history and activity suggestions.',
  },
  model: {
    provider: 'llm',
    title: 'Assist with replies',
    fields:
      'Current message, estimates, recent measurements and permitted context for choosing a vetted reply.',
    decline: 'Use the built-in replies.',
  },
  'document-memory': {
    provider: 'pinecone',
    title: 'Remember reviewed results',
    fields: 'Only reviewed report values, units and dates selected for memory.',
    decline: 'Keep reviewed values out of memory.',
    requires: 'memory',
  },
  'document-model': {
    provider: 'llm',
    title: 'Use reviewed results in replies',
    fields: 'Reviewed result names, values, units and flags for your report questions.',
    decline: 'Keep report data out of model requests.',
    requires: 'model',
  },
  audit: {
    provider: 'workos',
    title: 'Keep an external activity audit',
    fields:
      'Document creation and save events, time, service region and opaque actor and resource references. No text or filenames.',
    decline: 'Sign-in and device control still work.',
  },
};
const recipients: Record<Provider, string> = {
  box: 'Box',
  deepgram: 'Deepgram',
  pinecone: 'Pinecone',
  llm: 'Language model',
  workos: 'WorkOS',
};
const decision = z.object({
  id: z.number(),
  version: z.number(),
  granted: z.number(),
  destination: z.string(),
  terms_json: z.string().nullable(),
  effective_at: z.string(),
});

export class SharingError extends Error {
  constructor(
    readonly status: 403 | 409,
    message: string,
  ) {
    super(message);
  }
}

export class ConsentLedger {
  private operations = new AsyncLocalStorage<{
    grants: Map<Purpose, number>;
    check?: () => void;
  }>();
  private extra = new AsyncLocalStorage<Purpose>();
  private evidence = new AsyncLocalStorage<() => void>();
  private failures = new Set<Provider>();
  constructor(
    private db: DatabaseSync,
    private config: Config,
    private gate: PersonalGate | undefined,
    private clock: () => Date,
  ) {}
  get demonstration() {
    return (
      globalThis.__HERSPACE_DEV__ && !this.gate && this.config.HERSPACE_CONNECTOR_MODE === 'preview'
    );
  }
  private approval(purpose: Purpose, destination: string) {
    const lastStop = this.db
      .prepare(
        "SELECT max(id) AS id FROM consent_events WHERE profile_id='owner' AND purpose IN (?,?) AND granted=0",
      )
      .get(purpose, policies[purpose].requires ?? purpose);
    return digest(JSON.stringify([purpose, destination, lastStop?.id ?? 0]));
  }
  private disclosure(purpose: Purpose, forDecision = false, latest = this.latest(purpose)) {
    const policy = policies[purpose];
    const provider = policy.provider;
    const fixture =
      globalThis.__HERSPACE_DEV__ && this.config.HERSPACE_CONNECTOR_MODE === 'preview';
    const connection = connectorIds(this.config)[provider];
    const terms = this.gate?.providers?.[provider];
    const recipient =
      terms?.recipient ??
      (provider === 'llm' && connection ? this.config.HERSPACE_LLM_PROVIDER : recipients[provider]);
    const pin =
      provider === 'box'
        ? this.db.prepare("SELECT account_digest FROM provider_accounts WHERE provider='box'").get()
            ?.account_digest
        : undefined;
    const configured = fixture
      ? ((globalThis.__HERSPACE_DEV__ && this.demonstration) ||
          (!!this.gate?.synthetic && provider !== 'deepgram')) &&
        provider !== 'workos'
      : !!(
          connection &&
          terms &&
          terms.environment === this.gate?.environment &&
          terms.connection === connection &&
          terms.retention.trim() &&
          terms.removal.trim() &&
          terms.version > 0 &&
          (globalThis.__HERSPACE_DEV__ ||
            !!(
              terms.commitment &&
              terms.until &&
              terms.until > Date.now() &&
              this.gate?.verifyConnector
            )) &&
          (provider !== 'workos' || !!this.config.HERSPACE_WORKOS_ORG_ID) &&
          (provider !== 'box' || (terms.account && (!pin || pin === digest(terms.account)))) &&
          (provider !== 'llm' || this.config.HERSPACE_LLM_MODEL)
        );
    const retention = fixture
      ? 'Fictional examples only. No external delivery.'
      : (terms?.retention ?? 'Retention has not been verified.');
    const removal = fixture
      ? 'Reset the example or remove your local entries.'
      : (terms?.removal ?? 'Removal has not been verified.');
    const version = fixture ? 1 : (terms?.version ?? 1);
    const legacy = (commitment: string | undefined, revision: number) =>
      digest(
        JSON.stringify([
          this.gate?.environment,
          provider,
          recipient,
          connection,
          terms?.account,
          ...(provider === 'workos' ? [this.config.HERSPACE_WORKOS_ORG_ID] : []),
          commitment,
          terms?.detail,
          purpose,
          retention,
          removal,
          policy.fields,
          revision,
        ]),
      );
    const disclosure = {
      ...policy,
      configured,
      recipient,
      retention,
      removal,
      version,
      fixture,
      detail: terms?.detail,
      checkedAt: terms?.checkedAt,
    };
    const use = terms?.reviewedUse;
    const identity = use
      ? digest(
          JSON.stringify([
            'consent-use',
            use.identity,
            purpose,
            policy.requires,
            savedTerms(disclosure),
          ]),
        )
      : legacy(terms?.commitment, version);
    // A legacy decision can only match by reproducing its complete original
    // destination hash and disclosure. Never rewrite the event or its grant ID.
    const equivalent =
      use &&
      latest?.granted &&
      latest.destination !== identity &&
      use.legacy.some(
        (r) =>
          r.version === latest.version && legacy(r.commitment, r.version) === latest.destination,
      ) &&
      changedTerms(latest.terms_json, disclosure)?.length === 0;
    const destination = equivalent ? latest.destination : identity;
    return {
      ...disclosure,
      destination,
      approval:
        forDecision && terms?.commitment && configured
          ? this.approval(purpose, identity)
          : undefined,
    };
  }
  history(purpose: Purpose, before?: number) {
    return disclosureHistory(this.db, purpose, before);
  }
  private latest(purpose: Purpose) {
    const row = this.db
      .prepare(
        "SELECT * FROM consent_events WHERE profile_id='owner' AND purpose=? ORDER BY id DESC LIMIT 1",
      )
      .get(purpose);
    return row ? decision.parse(row) : null;
  }
  private current(purpose: Purpose) {
    if (globalThis.__HERSPACE_DEV__ && this.demonstration) return 1;
    const record = this.latest(purpose);
    if (!record?.granted) return 0;
    const info = this.disclosure(purpose, false, record);
    return info.configured && info.destination === record.destination ? record.id : 0;
  }
  grant(purpose: Purpose): number {
    if (this.gate?.active && !this.gate.active()) return 0;
    const current = this.current(purpose);
    const snapshot = this.operations.getStore();
    snapshot?.check?.();
    if (snapshot && snapshot.grants.get(purpose) !== current) return 0;
    const dependency = policies[purpose].requires;
    return dependency && !this.grant(dependency) ? 0 : current;
  }
  modelUnavailable() {
    return !!this.latest('model')?.granted && !this.current('model');
  }
  memoryUnavailable() {
    return !!this.latest('memory')?.granted && !this.current('memory');
  }
  boxAccount() {
    this.require('box');
    const account = this.gate?.providers?.box?.account;
    if (!account) throw new SharingError(403, 'Reconnect your own Box account to continue.');
    return { account, grant: this.grant('box') };
  }
  atCapture(purpose: Purpose, occurredAt: string) {
    const grant = this.grant(purpose);
    if (globalThis.__HERSPACE_DEV__ && this.demonstration) return grant;
    return grant && String(this.latest(purpose)?.effective_at) <= occurredAt ? grant : 0;
  }
  allows(purpose: Purpose): boolean {
    return !!this.grant(purpose);
  }
  require(purpose: Purpose) {
    if (!this.allows(purpose))
      throw new SharingError(
        403,
        this.disclosure(purpose).recipient +
          ' is unavailable or sharing is off. Review Account & privacy.',
      );
  }
  run<T>(work: () => T, check?: () => void) {
    if (globalThis.__HERSPACE_DEV__ && this.demonstration) return work();
    const snapshot = new Map(
      consentPurpose.options.map((purpose) => [purpose, this.current(purpose)] as const),
    );
    return this.operations.run({ grants: snapshot, check }, work);
  }
  withDocument<T>(purpose: 'document-memory' | 'document-model', work: () => T) {
    this.require(purpose);
    return this.extra.run(purpose, work);
  }
  whileCurrent<T>(check: () => void, work: () => T) {
    check();
    return this.evidence.run(check, work);
  }
  authorize(provider: Provider) {
    const check = this.operations.getStore()?.check;
    const evidence = this.evidence.getStore();
    const parent = operation[provider];
    const purpose = this.extra.getStore() ?? parent;
    if (policies[purpose].provider !== provider)
      throw new SharingError(403, 'Review sharing before continuing.');
    const base = this.grant(parent);
    const grant = purpose === parent ? base : this.grant(purpose);
    const verify = () => {
      check?.();
      evidence?.();
      if (provider !== 'box' && openNotice(this.db, 'owner'))
        throw new SharingError(409, 'Read the urgent guidance before continuing.');
      if (
        !base ||
        !grant ||
        this.grant(parent) !== base ||
        (parent !== purpose && this.grant(purpose) !== grant)
      )
        throw new SharingError(403, 'Sharing changed. Review Account & privacy.');
    };
    verify();
    return verify;
  }
  beginRequest(provider: Provider, timeout: number, operationId?: string) {
    if (
      globalThis.__HERSPACE_DEV__ &&
      (this.demonstration || this.config.HERSPACE_CONNECTOR_MODE === 'preview')
    )
      return;
    const purpose = this.extra.getStore() ?? operation[provider];
    const grant = this.grant(purpose);
    if (!grant) throw new SharingError(403, 'Review sharing before continuing.');
    const record = this.latest(purpose);
    if (!record || record.id !== grant)
      throw new SharingError(403, 'Review sharing before continuing.');
    const { recipient } = this.disclosure(purpose, false, record);
    const finish = beginExchange(
      this.db,
      purpose,
      recipient,
      grant,
      record.destination,
      record.version,
      timeout,
      this.clock,
      operationId,
    );
    return (status: number) => {
      finish(status);
      if (this.current(purpose) === grant) this.report(provider, status >= 200 && status < 300);
    };
  }
  private context(purpose: Purpose, destination: string) {
    const parent = policies[purpose].requires;
    return {
      db: this.db,
      purpose,
      destination,
      grant: this.grant(purpose),
      parentGrant: parent ? this.grant(parent) : 0,
      now: this.clock().toISOString(),
    };
  }
  inspectOperation(id: string) {
    for (const purpose of consentPurpose.options) {
      const result = operationDetails(
        this.context(purpose, this.disclosure(purpose).destination),
        id,
      );
      if (result) return result;
    }
    return null;
  }
  approvedAuditAction(action: string) {
    if (openNotice(this.db, 'owner')) return false;
    return this.gate?.providers?.workos?.actions?.includes(action) && this.grant('audit');
  }
  report(provider: Provider, success: boolean) {
    if (success) this.failures.delete(provider);
    else this.failures.add(provider);
  }
  list() {
    return consentPurpose.options.map((purpose) => {
      const latest = this.latest(purpose);
      const { destination, ...info } = this.disclosure(purpose, true, latest);
      const { recentRequest, latestJob } = serviceActivity(this.context(purpose, destination));
      const granted = !!this.current(purpose);
      const missingRoute = !info.configured && !this.gate?.providers?.[info.provider];
      const enabled = granted && (!info.requires || !!this.current(info.requires));
      const degraded =
        this.failures.has(info.provider) ||
        !!(
          recentRequest?.currentGrant &&
          ['failed', 'unknown', 'refused'].includes(recentRequest.stage)
        );
      const availability = !info.configured
        ? 'unavailable'
        : enabled && degraded
          ? 'degraded'
          : 'configured';
      const status = !info.configured
        ? 'unavailable'
        : globalThis.__HERSPACE_DEV__ && this.demonstration
          ? 'simulated'
          : !granted
            ? 'off'
            : !enabled
              ? 'waiting'
              : degraded
                ? 'degraded'
                : 'on';
      const issued = this.db
        .prepare(
          "SELECT effective_at,terms_json,destination FROM consent_events WHERE profile_id='owner' AND purpose=? AND granted=1 ORDER BY id DESC LIMIT 1",
        )
        .get(purpose);
      return {
        ...info,
        purpose,
        introduction:
          info.approval && this.gate?.providers?.[info.provider]?.reviewedUse
            ? digest('introduction:' + info.approval)
            : undefined,
        availability,
        permission: latest?.granted
          ? granted || missingRoute
            ? 'allowed'
            : 'review'
          : !latest
            ? 'undecided'
            : issued
              ? 'withdrawn'
              : 'declined',
        recentRequest,
        latestJob,
        granted: info.configured && granted,
        enabled: info.configured && enabled,
        status,
        grantedAt: issued ? z.iso.datetime().parse(issued.effective_at) : null,
        withdrawnAt: latest && !latest.granted ? latest.effective_at : null,
        reviewRequired: !missingRoute && !!latest?.granted && latest.destination !== destination,
        ...(info.configured && issued && issued.destination !== destination
          ? { changes: changedTerms(issued.terms_json, info) }
          : {}),
      };
    });
  }
  declineInitialChoices(at: string) {
    if (!this.db.isTransaction || this.demonstration)
      throw new SharingError(409, 'Review sharing in Account & privacy.');
    for (const purpose of consentPurpose.options) {
      const prior = this.latest(purpose);
      if (prior?.granted)
        throw new SharingError(
          409,
          'Sharing choices changed on another device. Review Account & privacy.',
        );
      if (prior) continue;
      const { version, destination } = this.disclosure(purpose);
      this.db
        .prepare(
          "INSERT INTO consent_events(profile_id,purpose,version,granted,destination,effective_at) VALUES('owner',?,?,0,?,?)",
        )
        .run(purpose, version, destination, at);
    }
  }
  decide(
    purpose: Purpose,
    granted: boolean,
    version: number,
    approval?: string,
    onlyIfUndecided = false,
  ) {
    if (globalThis.__HERSPACE_DEV__ && this.demonstration)
      throw new SharingError(403, 'Fictional examples use simulated connectors.');
    transaction(this.db, () => {
      const last = this.latest(purpose);
      const info = this.disclosure(purpose, true, last);
      // The inventory can renew while a disclosure is open. Only its exact,
      // still verified approval can carry that review across the renewal.
      const sameReview =
        !!this.gate?.providers?.[info.provider]?.reviewedUse &&
        !!info.approval &&
        info.approval === approval &&
        version > 0 &&
        version < info.version;
      if (
        (onlyIfUndecided && (granted || last)) ||
        (version !== info.version && !sameReview) ||
        (granted && info.configured && info.approval !== approval)
      )
        throw new SharingError(409, 'The disclosure changed. Review it again.');
      if (granted && !info.configured) throw new SharingError(403, 'This service is unavailable.');
      if (granted && info.requires && !this.grant(info.requires))
        throw new SharingError(409, 'Allow the related use first, then review this choice.');
      if (last && last.granted === Number(granted) && last.destination === info.destination) return;
      const record = (target: Purpose, allow: boolean) => {
        const policy = this.disclosure(target);
        const at = this.clock().toISOString();
        const write = this.db
          .prepare(
            "INSERT INTO consent_events(profile_id,purpose,version,granted,destination,effective_at,terms_json) VALUES('owner',?,?,?,?,?,?)",
          )
          .run(
            target,
            policy.version,
            Number(allow),
            policy.destination,
            at,
            allow ? savedTerms(policy) : null,
          );
        if (!allow && target === 'box')
          this.db.prepare("DELETE FROM box_locations WHERE profile_id='owner'").run();
        if (!allow && target === 'memory') invalidatePatterns(this.db, 'owner');
        if (!allow) this.gate?.withdrawn?.(target, Number(write.lastInsertRowid), at);
      };
      if (granted && purpose === 'box' && this.gate?.providers?.box?.account) {
        this.db
          .prepare("INSERT OR IGNORE INTO provider_accounts VALUES('box',?)")
          .run(digest(this.gate.providers.box.account));
      }
      if (purpose === 'memory') retireAnswers(this.db, 'owner');
      if (purpose === 'model' || purpose === 'document-model') retireReports(this.db, 'owner');
      record(purpose, granted);
      if (granted && (purpose === 'memory' || purpose === 'document-memory')) {
        this.db
          .prepare(
            `UPDATE provider_jobs SET status='cancelled',lease_until=NULL,next_at=NULL,updated_at=?,
        evidence=CASE WHEN status='sending' THEN 'unknown' ELSE evidence END
        WHERE destination='memory' AND status NOT IN ('complete','cancelled') AND (?='memory' OR document_grant_id IS NOT NULL)`,
          )
          .run(this.clock().toISOString(), purpose);
      }
      if (!granted) {
        if (purpose === 'memory' || purpose === 'document-memory') {
          this.db
            .prepare(
              "UPDATE provider_jobs SET status='cancelled',next_at=NULL,lease_until=NULL,updated_at=?,evidence=CASE WHEN status='sending' THEN 'unknown' ELSE evidence END WHERE destination='memory' AND status NOT IN ('complete','cancelled') AND (document_grant_id IS NOT NULL OR ?='memory')",
            )
            .run(this.clock().toISOString(), purpose);
        }
        for (const child of consentPurpose.options)
          if (policies[child].requires === purpose && this.latest(child)?.granted)
            record(child, false);
        this.failures.delete(info.provider);
      }
    });
    return this.list();
  }
  remember(source: string, document = false, revision = 1) {
    if (globalThis.__HERSPACE_DEV__ && this.demonstration) return;
    this.require('memory');
    if (document) this.require('document-memory');
    this.db
      .prepare(
        `INSERT OR REPLACE INTO memory_sources SELECT 'owner',?,?,?,? FROM entry_sources
       WHERE source_id=? AND profile_id='owner' AND revision=? AND removed_at IS NULL
       AND NOT EXISTS(SELECT 1 FROM provider_jobs j WHERE j.source_id=entry_sources.source_id
         AND j.profile_id=entry_sources.profile_id AND j.revision=entry_sources.revision AND j.status='cancelled')`,
      )
      .run(
        source,
        this.grant('memory'),
        document ? this.grant('document-memory') : null,
        revision,
        source,
        revision,
      );
  }
  resolveMemory(row: {
    _id: string;
    revision?: number;
    kind: string;
    proof?: string;
    purpose?: string;
    recordedDate: string;
    representation?: number;
  }) {
    if (!row.revision || !row.proof || !row.purpose || !row.representation) return null;
    const copy = this.db
      .prepare(
        `SELECT m.source_id FROM memory_copies m JOIN entry_sources s USING(profile_id,source_id,revision)
      JOIN provider_jobs j USING(profile_id,source_id,revision,operation_id)
      WHERE m.profile_id='owner' AND m.remote_id=? AND m.proof=? AND m.revision=? AND m.kind=? AND m.recorded_date=?
      AND m.purpose=? AND m.representation=? AND m.removed_at IS NULL AND m.confirmed_at IS NOT NULL
      AND s.removed_at IS NULL AND j.status='complete' AND j.evidence='confirmed'`,
      )
      .get(
        row._id,
        row.proof,
        row.revision,
        row.kind,
        row.recordedDate,
        row.purpose,
        row.representation,
      );
    if (!copy || !this.canRecall(String(copy.source_id), false, row.revision)) return null;
    this.db
      .prepare(
        "UPDATE memory_copies SET retrieved_at=? WHERE profile_id='owner' AND remote_id=? AND revision=? AND removed_at IS NULL",
      )
      .run(this.clock().toISOString(), row._id, row.revision);
    return String(copy.source_id);
  }
  canRecall(source: string, forModel = false, revision?: number) {
    if (globalThis.__HERSPACE_DEV__ && this.demonstration) {
      const entry = this.db
        .prepare('SELECT revision FROM entry_sources WHERE source_id=? AND removed_at IS NULL')
        .get(source);
      return !!entry && (revision === undefined || revision === entry.revision);
    }
    const row = this.db
      .prepare("SELECT * FROM memory_sources WHERE profile_id='owner' AND source_id=?")
      .get(source);
    if (
      row &&
      !this.disclosure('memory').fixture &&
      !this.db
        .prepare(
          `SELECT 1 FROM memory_copies m JOIN entry_sources s USING(profile_id,source_id,revision)
      WHERE m.profile_id='owner' AND m.source_id=? AND m.revision=? AND m.confirmed_at IS NOT NULL AND m.removed_at IS NULL AND s.removed_at IS NULL`,
        )
        .get(source, row.revision!)
    )
      return false;
    return (
      !!row &&
      (revision === undefined || revision === row.revision) &&
      this.allows('memory') &&
      row.grant_id === this.grant('memory') &&
      (row.document_grant_id === null ||
        (row.document_grant_id === this.grant('document-memory') &&
          (!forModel || this.allows('document-model'))))
    );
  }
}
