import { correlate, compareAccounts } from './correlation.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { stamp, scopeReceipt } from '../connectors/assignment.js';
import { dispatch, smallResult } from '../managed/routing.js';
import { routingSettings, type RoutingSettings } from '../managed/settings.js';
import { inspection, type Inspection } from '../personal/inspection.js';
import { privateFile } from '../personal/volume.js';
import { serviceOrigin } from '../provisioning/destination.js';
import { readAssignment, type Allocation } from '../provisioning/ledger.js';

const action = z.enum(['observe', 'begin', 'clear']);
const cases = [
  [
    'S01',
    'Private allocation',
    'Two independent assignments and interrupted allocation reconciliation',
  ],
  ['S02', 'Scheduled preparation', 'Closed-client wake, recovery and non-repetition'],
  ['S03', 'Hosted sign-in', 'Fresh verification, recovery and device revocation'],
  ['S04', 'Audit', 'Independent event match and withdrawal'],
  ['S05', 'Box import', 'Original and changed file versions, mismatched destination refusal'],
  ['S06', 'Box delivery', 'Both destination bytes, partial recovery and stale file exclusion'],
  ['S07', 'Transcription', 'Distinct original recordings, transcription and silence handling'],
  ['S08', 'Synthesis', 'Audible approved reply and muted or urgent case'],
  ['S09', 'Memory writes', 'Read back an approved revision and exclude duplicate writes'],
  ['S10', 'Recall and removal', 'Correct retrieval and confirmed absence after removal'],
  ['S11', 'OpenAI', 'Applied decision and no fallback after failure'],
  ['S12', 'Anthropic', 'Applied decision and no fallback after failure'],
  ['S13', 'Gemini', 'Applied decision and no fallback after failure'],
  ['S14', 'OpenRouter', 'Approved downstream, applied decision and refusal'],
  ['S15', 'Apple notifications', 'Closed-app receipt and cancellation on both devices'],
  ['S16', 'Android notifications', 'Closed-app receipt and duplicate handling'],
  ['S17', 'Web notifications', 'Web Push, inbox, open tab and denied permission'],
  ['S18', 'Combined journey', 'Correlated outcomes and a separate owner declining every purpose'],
] as const;
type Row = (typeof cases)[number][0];
export function serviceMatrix(window?: Inspection['window']) {
  const events = window?.observations;
  const fields: Partial<Record<Row, number>> = events
    ? {
        S02: events.preparedWakes,
        S04: events.auditMatches,
        S05: events.boxImports,
        S06: events.boxPairs,
        S07: events.voiceInputs,
        S08: events.speechOutputs,
        S09: events.indexed,
        S10: events.recalled,
        S11: events.openai,
        S12: events.anthropic,
        S13: events['google-gemini'],
        S14: events.openrouter,
      }
    : {};
  return cases.map(([id, service, required]) => ({
    id,
    service,
    required,
    localRecords: fields[id] ?? null,
    positive: 'unverified',
    boundary: 'unverified',
  }));
}
const health = z.strictObject({ ok: z.literal(true), mode: z.literal('live') });
const deadline = () => AbortSignal.timeout(15000);
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
function inspectAssignment(
  db: DatabaseSync,
  row: Allocation,
  routes: RoutingSettings,
  report: Inspection,
) {
  const found = db.prepare('SELECT receipt FROM processor_inventory WHERE job=?').get(row.job);
  if (!found) return false;
  const receipt = scopeReceipt.parse(JSON.parse(String(found.receipt)));
  const assigned = receipt.assignment;
  if (
    assigned.job !== row.job ||
    assigned.owner !== row.owner ||
    assigned.sprite !== row.sprite ||
    assigned.environment !== row.environment ||
    receipt.until > row.end ||
    receipt.observed > Date.now() + 5000
  )
    throw new Error('Unconfirmed inventory.');
  assigned.roles = assigned.roles.filter(
    (r) => r.role !== 'workos' || r.organization === routes.auditOrganization,
  );
  return receipt.until > Date.now() && report.processorReceipt === stamp(receipt);
}
const healthOnly = async (origin: string) => {
  const response = await fetch(origin + '/api/health', {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: deadline(),
  });
  return health.parse(await smallResult(response));
};
export async function checkSprite(args: string[], env: NodeJS.ProcessEnv) {
  const selected = action.safeParse(
    args.length === 1 ? args[0] : args.length ? null : 'observe',
  ).data;
  const summary = {
    version: 1,
    action: selected ?? 'invalid',
    observed: new Date().toISOString(),
    qualified: false,
    scope:
      'Private service observations only. No client activity, provider outcome or failure is inferred.',
    liveness: false,
    rows: serviceMatrix(),
  };
  const blocked = (why: string, code = 1) => ({
    code,
    report: { ...summary, status: 'unverified', why },
  });
  if (!selected) return blocked('Unsupported verification operation.');
  const url = env.HERSPACE_SPRITE_URL;
  const origin = url && serviceOrigin(url);
  if (!origin) return blocked('An approved private Sprite origin is required.', 2);
  const reference = z.uuid().safeParse(env.HERSPACE_QUALIFICATION_REFERENCE).data;
  const run = z.uuid().safeParse(env.HERSPACE_QUALIFICATION_RUN).data;
  const registry = env.HERSPACE_ACCESS_DB_PATH;
  if (selected !== 'observe' && (!run || !reference || env.HERSPACE_APPROVED_RUN !== run))
    return blocked('Explicit authority for this test run is required.', 2);
  try {
    const routes = routingSettings(env);
    if (!routes || !registry || !reference || !run) {
      if (selected !== 'observe')
        return blocked('Approved assignment and private routing authority are required.', 2);
      await healthOnly(origin);
      summary.liveness = true;
      return blocked(
        'Liveness alone cannot verify a service. No authenticated observations were made.',
        2,
      );
    }
    privateFile(registry);
    const db = new DatabaseSync(registry, { readOnly: true });
    try {
      if (!db.prepare('SELECT 1 FROM registry_binding WHERE id=1').get())
        return blocked('Unassigned registry.');
      const row = readAssignment(db, reference);
      if (row.url !== origin) return blocked('Destination does not match the approved assignment.');
      const live = await dispatch(
        routes,
        row,
        { method: 'GET', path: '/api/health', headers: {}, body: Buffer.alloc(0) },
        'control',
        deadline(),
      );
      health.parse(await smallResult(live));
      summary.liveness = true;
      const build = digest('dist/release/owner/owner.js');
      const observe = async (write = false) => {
        const result = await dispatch(
          routes,
          row,
          {
            method: write ? 'POST' : 'GET',
            path: '/internal/qualification',
            headers: {
              'idempotency-key': run,
              ...(write ? { 'content-type': 'application/json' } : {}),
            },
            body: write ? Buffer.from(JSON.stringify({ action: selected, run })) : Buffer.alloc(0),
          },
          'control',
          deadline(),
        );
        const data = inspection.parse(await smallResult(result, 16384));
        const current = readAssignment(db, reference);
        if (
          current.job !== row.job ||
          current.environment !== row.environment ||
          current.owner !== row.owner ||
          current.subject !== row.subject ||
          current.sprite !== row.sprite ||
          current.url !== origin ||
          current.name !== row.name ||
          current.image !== row.image ||
          current.status !== 'ready' ||
          current.end <= Date.now() ||
          current.partial !== 0 ||
          data.binding !== stamp([row.owner, row.environment, run]) ||
          data.build !== build ||
          Math.abs(Date.now() - Date.parse(data.observed)) > 60000 ||
          (data.window &&
            (data.window.receipt !== stamp([run, row.environment]) ||
              !data.window.sameBuild ||
              Date.parse(data.window.started) > Date.parse(data.observed))) ||
          data.designated !== !!data.grants ||
          (!data.designated && (data.window || data.provider || data.processorReceipt))
        )
          throw new Error('Unconfirmed assignment.');
        return data;
      };
      let result = await observe();
      if (result.runtime && result.runtime !== stamp([row.sprite, row.name, run]))
        return blocked('Runtime assignment mismatch.');
      const runtimeMatched = !!result.runtime;
      if (selected !== 'observe') {
        if (!result.designated || !runtimeMatched || !result.storage.volume)
          return blocked(
            'A dedicated test deployment with matching private storage is required.',
            2,
          );
        if (selected === 'clear' && !result.window)
          return blocked('No matching active test window.', 2);
        const changed = await observe(true);
        if (
          changed.runtime !== result.runtime ||
          !changed.designated ||
          !changed.storage.volume ||
          (selected === 'begin') !== !!changed.window
        )
          return blocked('Operation was not confirmed.');
        result = changed;
      }
      const processorInventory = inspectAssignment(db, row, routes, result);
      const window = result.window;
      const scopeReady = runtimeMatched && result.storage.volume && result.designated;
      const persisted = scopeReady && !!window?.differentProcess;
      const receipts = scopeReady ? window : null;
      const report = {
        ...summary,
        status: scopeReady ? 'observed' : 'unverified',
        candidate: { owner: build, api: 1, schema: result.schema, rules: result.rules },
        run: stamp([run]),
        runtimeMatched,
        zeroKeysVerified: result.zeroKeysVerified,
        designated: result.designated,
        storage: {
          ...result.storage,
          marker: !!window,
          differentProcess: window?.differentProcess ?? false,
          persisted,
        },
        processorInventory,
        grants: result.grants,
        selectedModel: result.provider,
        began: receipts?.started ?? null,
        requests: receipts?.requests ?? [],
        observations: receipts?.observations ?? null,
        journey: receipts ? correlate(db, row, run, receipts) : null,
        rows: serviceMatrix(receipts),
      };
      return { code: scopeReady && selected !== 'observe' ? 0 : 2, report };
    } finally {
      db.close();
    }
  } catch {
    return blocked(
      'Private verification failed. Check access, approval, runtime identity, release bytes and response integrity.',
    );
  }
}

export async function compareSprites(env: NodeJS.ProcessEnv) {
  const base = {
    version: 1,
    action: 'compare',
    observed: new Date().toISOString(),
    qualified: false,
  };
  const stop = (why: string, code = 2) => ({
    code,
    report: { ...base, status: 'unverified', why },
  });
  const second = env.HERSPACE_DECLINED_SPRITE_URL;
  const reference = env.HERSPACE_DECLINED_REFERENCE;
  if (
    !env.HERSPACE_ACCESS_DB_PATH ||
    !env.HERSPACE_SPRITE_URL ||
    !serviceOrigin(env.HERSPACE_SPRITE_URL) ||
    !second ||
    !serviceOrigin(second) ||
    !z.uuid().safeParse(reference).success ||
    !z.uuid().safeParse(env.HERSPACE_QUALIFICATION_REFERENCE).success ||
    !z.uuid().safeParse(env.HERSPACE_QUALIFICATION_RUN).success ||
    second === env.HERSPACE_SPRITE_URL ||
    reference === env.HERSPACE_QUALIFICATION_REFERENCE
  )
    return stop('Select two distinct approved test assignments under the same run.');
  const primary = (await checkSprite(['observe'], env)).report;
  if (!('journey' in primary) || !primary.journey || !primary.processorInventory)
    return stop('The first private window and current processor inventory could not be confirmed.');
  const declined = (
    await checkSprite(['observe'], {
      ...env,
      HERSPACE_SPRITE_URL: second,
      HERSPACE_QUALIFICATION_REFERENCE: reference,
    })
  ).report;
  if (
    !('journey' in declined) ||
    !declined.journey ||
    primary.run !== declined.run ||
    primary.candidate.owner !== declined.candidate.owner ||
    primary.candidate.schema !== declined.candidate.schema ||
    primary.candidate.rules !== declined.candidate.rules ||
    !declined.grants?.every((g) => g.permission === 'declined' && !g.enabled) ||
    declined.requests.length
  )
    return stop('A matching all-declined observation was not established.');
  const comparison = compareAccounts(primary.journey, declined.journey);
  if (!comparison.distinct) return stop('Independent private assignments were not confirmed.', 1);
  return {
    code: 2,
    report: {
      ...base,
      status: 'observed',
      run: primary.run,
      candidate: primary.candidate,
      comparison,
      joinedTurns: primary.journey.joinedTurns,
      joinedPairs: primary.journey.joinedPairs,
      writerRevoked: primary.journey.entry?.writerRevoked ?? false,
      scope:
        'Server receipts only. Client playback, visible results, recovery, downstream removal and boundary review require direct observation.',
    },
  };
}
