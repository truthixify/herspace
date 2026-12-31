import { observeClient, noteRead } from '../qualification/activity.js';
import { openInbox, setPreference, actOnAlert, resolveAlert } from './inbox.js';
import { personalDelivery } from '../personal/delivery.js';
import { coverageFor, deviceCapacity } from '../domain/reminder-plan.js';
import { patterns, decidePattern } from './patterns.js';
import { openNotice, readNotice } from '../storage/notices.js';
import { OwnerRights } from '../personal/rights.js';
import { ExportLedger, exportContents } from '../access/exports.js';
import { delegationField, sha } from '../personal/delegation.js';
import { nativeOrigin } from '../access/native.js';
import { setUpProfile, setupFor } from './setup.js';
import {
  devicePlan,
  finishingDeliveries,
  scheduleFor,
  recordDevicePlan,
} from '../domain/schedule.js';
import { history, changeHistory, historyEntry, urgentLogReceipt } from './history.js';
import { appointmentBrief } from '../vault/appointment-brief.js';
import { briefSources } from '../vault/selection.js';
import { listAppointments, saveAppointment } from './appointments.js';
import { checkRevision, startPregnancy, modifyPregnancy } from './pregnancies.js';
import { cycleFor, trackingFor } from '../storage/episodes.js';
import { localTime } from '../domain/dates.js';
import { consentPurpose } from '../domain/consent.js';
import { capturedWrite } from './receipts.js';
import { replacedReply } from '../storage/citations.js';
import { drainMemory } from '../agent/jobs.js';
import { cookie, type RequestAuthority } from '../access/sessions.js';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { z } from 'zod';
import { dashboard, contextFor } from '../agent/context.js';
import { careCatalog } from '../agent/recall.js';
import { indexRecord } from '../agent/memory.js';
import { reviseMessage, submitCorrection } from './conversations.js';
import { companionTurn } from '../agent/orchestrator.js';
import { maxBoxUpload } from '../connectors/box.js';
import { audioLimit } from '../connectors/deepgram.js';
import { publicTrace } from '../connectors/gateway.js';
import { auditSpriteEnvironment } from '../connectors/telemetry.js';
import { streamEvents } from '../domain/events.js';
import { runSchedulerTick } from '../domain/scheduler.js';
import { schemas } from '../storage/repositories.js';
import { readOriginal, savePrivate } from '../vault/original.js';
import { documentType } from '../vault/documents.js';
import { locateValues, reviewPermissions } from '../vault/evidence.js';
import { extractRecord } from '../vault/pdf-extractor.js';
import {
  checkBoxReview,
  uploadVerified,
  browseBox,
  importBox,
  sourceInfo,
} from '../vault/import.js';
import { syncRecords, uploadRecord } from '../vault/records.js';
import {
  recordView,
  modelApproved,
  reviewFor,
  reviewRecord,
  reviewSharing,
  verifyFixture,
} from '../vault/review.js';
import { savePair } from '../vault/box-pair.js';
import { deliveryStatus, readBriefFile } from '../vault/brief-delivery.js';
import { generateVisitBrief, confirmBrief } from '../vault/visit-brief.js';
import { reliefSession } from './care.js';
import { changeProfile, saveLog, savePeriod, acknowledge } from './actions.js';
import {
  HTTPError,
  guardResponse,
  jsonBody,
  multipart,
  sendError,
  sendJson,
  serveWeb,
  setResponsePolicy,
} from './http.js';
import { createRuntime, type Options } from './runtime.js';

export function createApp(options: Options) {
  const {
    db,
    config,
    env = process.env,
    webRoot = resolve(globalThis.__HERSPACE_DEV__ ? 'dist/development/www' : 'www/dist'),
  } = options;
  const gate = options.gate;
  if (
    !globalThis.__HERSPACE_DEV__ &&
    (!gate ||
      gate.synthetic ||
      options.clock ||
      options.fetchImpl ||
      config.HERSPACE_SURFACE !== 'personal' ||
      config.HERSPACE_CONNECTOR_MODE !== 'live' ||
      config.HERSPACE_DEMO_MODE !== 'false')
  )
    throw new Error('This runtime requires a live, verified personal service.');
  if (
    (config.HERSPACE_CONNECTOR_MODE === 'live' || config.HERSPACE_SURFACE === 'personal') &&
    !gate
  )
    throw new Error('Personal access requires an owner and device authorization service.');
  if (
    globalThis.__HERSPACE_DEV__ &&
    (config.HERSPACE_SURFACE === 'sample' || config.HERSPACE_SURFACE === 'managed')
  )
    throw new Error('Use the isolated access service for this surface.');
  if (
    gate &&
    (config.HERSPACE_DEMO_MODE === 'true' ||
      !gate.environment ||
      db.prepare("SELECT 1 FROM profile WHERE id<>'owner' LIMIT 1").get())
  )
    throw new Error('A dedicated owner environment is required.');
  const runtime = createRuntime(options);
  db.prepare("UPDATE turn_reviews SET stage='interrupted' WHERE stage='sending'").run();
  // An interrupted transfer must reconcile the existing files before sending either half again.
  db.prepare(
    `UPDATE brief_files SET destination=CASE WHEN markdown_id IS NOT NULL OR EXISTS(
    SELECT 1 FROM box_brief_parts p WHERE p.profile_id=brief_files.profile_id AND p.source_id=brief_files.source_id AND p.file_id IS NOT NULL
  ) THEN 'partial' ELSE 'failed' END WHERE destination='sending'`,
  ).run();
  db.prepare("UPDATE audit_events SET status='unknown' WHERE status='sending'").run();
  const { events, access, store, demo, clock, consent } = runtime;
  const streams = new Set<ServerResponse>();
  const exports = globalThis.__HERSPACE_DEV__
    ? undefined
    : new ExportLedger({
        db,
        get now() {
          return clock().getTime();
        },
      });
  const rights =
    !globalThis.__HERSPACE_DEV__ && gate
      ? new OwnerRights(db, gate, async ({ environment, sourceIds, receiptId }) => {
          const pins = db
            .prepare('SELECT remote_id,routing FROM cleanup_bindings WHERE receipt=?')
            .all(receiptId);
          if (
            pins.length !== sourceIds.length ||
            pins.some(
              (pin) =>
                pin.routing !== runtime.memory.routing ||
                !sourceIds.includes(String(pin.remote_id)),
            )
          )
            return 'blocked';
          const pin = gate.providers?.pinecone;
          if (
            !pin ||
            pin.environment !== environment ||
            pin.connection !== config.HERSPACE_PINECONE_CONN_ID
          )
            return 'blocked';
          return runtime.removeMemory(environment, sourceIds);
        })
      : undefined;
  if (gate && rights && !gate.withdrawn)
    gate.withdrawn = (purpose, decision, at) =>
      rights.ledger.withdrawal(gate.environment, purpose, decision, at);
  const inspect = () => auditSpriteEnvironment(env, config);
  const mode = config.HERSPACE_CONNECTOR_MODE;
  function schedule(id: string, force = false) {
    const profile = store.profiles.get(id);
    if (profile) return scheduleFor(store, profile, clock(), events, force);
  }
  function tick(id: string) {
    const delivered = runSchedulerTick(
      clock(),
      db,
      events,
      id,
      gate?.active
        ? {
            clock,
            check: () => {
              if (!gate.active?.()) throw new HTTPError(403, 'Scheduling is unavailable.');
            },
          }
        : undefined,
    );
    schedule(id);
    return delivered;
  }
  function calendarStamp(device: string, cycle: ReturnType<typeof cycleFor>) {
    return sha(JSON.stringify([device, cycle]));
  }
  function state(profile: Parameters<typeof dashboard>[1], now: Date, device?: string) {
    const reminderSchedule = devicePlan(scheduleFor(store, profile, now, events), device);
    const current = dashboard(store, profile, now, device);
    if (device) {
      // An explicit empty list retires previous deliveries. Older services omit this field.
      reminderSchedule.inFlight = finishingDeliveries(
        store,
        profile,
        device,
        now,
        current.reminders,
      );
    }
    const conversations = current.conversations.map((c) => {
      const ref = c.lookup?.source;
      if (
        !demo &&
        c.safety_level !== 'urgent' &&
        c.cited_record_ids_json.some(
          (id) =>
            !modelApproved(store, profile.id, id, consent) ||
            !current.records.some((r) => r.id === id && r.revision === c.review?.reportRevision),
        )
      )
        return {
          ...c,
          reply_text: replacedReply,
          assistance: null,
          audio_available: 0,
          review: c.review
            ? { ...c.review, stage: 'retired' as const, synthesized: false, reportRevision: null }
            : null,
          cited_record_ids_json: [],
          cited_memory_ids_json: [],
          suggested_activities_json: [],
        };
      if (
        c.safety_level !== 'urgent' &&
        (c.lookup?.route === 'retired' ||
          (c.lookup?.route === 'memory' && ref && !consent.canRecall(ref.id, false, ref.revision)))
      )
        return {
          ...c,
          reply_text: replacedReply,
          review: c.review
            ? { ...c.review, stage: 'retired' as const, synthesized: false, reportRevision: null }
            : null,
          assistance: null,
          audio_available: 0,
          lookup: { route: 'retired' as const, basis: 'changed' as const, source: null },
          suggested_activities_json: [],
          cited_memory_ids_json: [],
        };
      return {
        ...c,
        cited_memory_ids_json: c.cited_memory_ids_json.filter((id) => consent.canRecall(id)),
      };
    });
    return {
      ...current,
      sourceDates: Object.fromEntries(
        conversations.flatMap((c) =>
          c.cited_memory_ids_json.map((id) => [id, current.sourceDates[id]]),
        ),
      ),
      reminderSchedule,
      calendarStamp: device ? calendarStamp(device, current.cycle) : undefined,
      scheduleRevision: reminderSchedule.revision,
      conversations,
      mode,
      demo,
      consents: consent.list(),
      syncedAt: now.toISOString(),
      setup: setupFor(db, profile.id),
    };
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    setResponsePolicy(res);
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    const key = req.method + ' ' + path;
    if (
      !globalThis.__HERSPACE_DEV__ &&
      (searchParams.has('now') || searchParams.has('clock') || searchParams.has('simulate'))
    )
      throw new HTTPError(422, 'Unsupported request parameters.');
    if (gate?.control && gate.active?.() && key === 'POST /internal/delivery' && req.url === path) {
      await gate.control(req);
      const proof = req.headers[delegationField];
      const query = await jsonBody(req);
      if (typeof proof !== 'string' || !gate.active())
        throw new HTTPError(403, 'Delivery unavailable.');
      res.setHeader('x-herspace-response', sha(proof));
      const prepared = tick('owner');
      return sendJson(
        res,
        personalDelivery(store, clock(), query, prepared.length, gate.environment),
      );
    }
    if (rights && gate?.control && key === 'POST /internal/rights' && req.url === path) {
      await gate.control(req);
      const proof = req.headers[delegationField];
      if (typeof proof === 'string') res.setHeader('x-herspace-response', sha(proof));
      const result = await rights.control(await jsonBody(req), async () => {
        await Promise.allSettled([...personalWork]);
      });
      return sendJson(res, result);
    }
    if (options.internal && gate && path.startsWith('/internal/'))
      return options.internal(req, res, consent);
    if (!path.startsWith('/api/')) {
      if (!globalThis.__HERSPACE_DEV__) throw new HTTPError(404, 'Unknown route.');
      if (req.method !== 'GET' && req.method !== 'HEAD')
        throw new HTTPError(405, 'Unsupported method.');
      return serveWeb(webRoot, path, res, req.method === 'HEAD');
    }
    if (
      !(gate && nativeOrigin(req)) &&
      (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host))
    )
      throw new HTTPError(403, 'Same-origin requests only.');
    if (key === 'GET /api/health') return sendJson(res, { ok: true, mode });
    if (globalThis.__HERSPACE_DEV__ && !gate && key === 'GET /api/session')
      return sendJson(res, { surface: 'development', synthetic: true, authenticated: false });
    if (gate && key === 'POST /api/cron/tick') {
      if (!(await gate.scheduler(req)))
        throw new HTTPError(403, 'Scheduler authorization required.');
      z.strictObject({}).parse(await jsonBody(req));
      return sendJson(res, { delivered: tick('owner').length });
    }
    const authority = await gate?.authorize(req);
    if (gate && (!authority || authority.environment !== gate.environment))
      throw new HTTPError(403, 'This space is unavailable.');
    if (authority) {
      authority.check();
      guardResponse(res, authority.check);
      const proof = req.headers[delegationField];
      if (typeof proof === 'string') res.setHeader('x-herspace-response', sha(proof));
    }
    const handle = () =>
      consent.run(() => authorized(req, res, path, searchParams, authority), authority?.check);
    if (
      authority &&
      gate &&
      !gate.synthetic &&
      env.HERSPACE_QUALIFICATION_ENVIRONMENT === authority.environment &&
      mode === 'live' &&
      (key === 'GET /api/state' ||
        key === 'POST /api/logs' ||
        key === 'POST /api/vault/visit-brief' ||
        (req.method === 'GET' && path.startsWith('/api/history/')) ||
        path.startsWith('/api/companion/') ||
        path.startsWith('/api/conversations/'))
    ) {
      return observeClient(db, authority.device.id, handle);
    }
    return handle();
  }
  async function authorized(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    searchParams: URLSearchParams,
    authority?: RequestAuthority,
  ) {
    const key = req.method + ' ' + path;

    const readJson = async () => {
      const body = await jsonBody(req);
      authority?.check();
      return body;
    };
    if (
      globalThis.__HERSPACE_DEV__ &&
      !gate &&
      access.privateAccess &&
      !(await access.authorized(cookie(req, '__Host-herspace_session'), clock()))
    )
      throw new HTTPError(401, 'Sign in with your private session to continue.');
    function verifiedRemoval() {
      const id = req.headers['idempotency-key'];
      if (
        typeof id !== 'string' ||
        authority?.elevation?.purpose !== 'remove' ||
        authority.elevation.operation !== id
      )
        throw new HTTPError(403, 'Verify this removal first.');
      return id;
    }
    if (rights && key === 'POST /api/removals') {
      const operation = verifiedRemoval();
      z.strictObject({
        operationId: z.literal(operation),
        confirm: z.literal(true),
        destination: z.literal('memory'),
      }).parse(await readJson());
      return sendJson(res, await rights.removeMemory(operation));
    }
    if (exports && authority && path.startsWith('/api/exports')) {
      if (key === 'GET /api/exports') return sendJson(res, { copies: exports.copies(authority) });
      if (key === 'GET /api/exports/available')
        return sendJson(res, { tickets: exports.available(authority) });
      if (key === 'POST /api/exports') {
        const operation = req.headers['idempotency-key'];
        if (
          typeof operation !== 'string' ||
          authority.elevation?.purpose !== 'export' ||
          authority.elevation.operation !== operation
        )
          throw new HTTPError(403, 'Verify your account to export.');
        return sendJson(res, exports.start(authority, await readJson(), operation));
      }
      const exportPath = path.match(/^\/api\/exports\/([a-f0-9-]+)(\/download)?$/);
      if (req.method === 'GET' && exportPath) {
        const id = z.uuid().parse(exportPath[1]);
        if (!exportPath[2]) return sendJson(res, exports.status(authority, id));
        authority.watch(res);
        return exports.download(authority, id, res, (kind) => exportContents(db, kind, clock()));
      }
      throw new HTTPError(404, 'Export unavailable.');
    }
    if (req.method === 'GET' && path.startsWith('/api/operations/')) {
      const id = z.uuid().safeParse(path.slice('/api/operations/'.length));
      const detail =
        authority && id.success && !searchParams.size ? consent.inspectOperation(id.data) : null;
      if (!detail) throw new HTTPError(404, 'Operation unavailable.');
      return sendJson(res, { operation: detail });
    }
    if (key === 'GET /api/sprite/inspect') {
      const counts = Object.fromEntries(
        Object.keys(schemas).map((table) => [
          table,
          db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
        ]),
      );
      const pages = Number(db.prepare('PRAGMA page_count').get()?.page_count);
      const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size);
      const audit = inspect();
      const services = consent
        .list()
        .map(
          ({
            purpose,
            recipient,
            availability,
            permission,
            enabled,
            version,
            recentRequest,
            latestJob,
          }) => ({
            purpose,
            recipient,
            availability,
            permission,
            enabled,
            version,
            recentRequest,
            latestJob,
          }),
        );
      return sendJson(res, {
        mode: audit.mode,
        spriteHost: audit.spriteHost,
        spriteId: audit.spriteId,
        region: audit.region,
        dbPath: audit.dbPath,
        zeroKeysVerified: audit.zeroKeysVerified,
        leakedKeyNames: globalThis.__HERSPACE_DEV__ && !gate ? audit.leakedKeyNames : [],
        configuredConnectors: audit.configuredConnectors
          .filter(
            ({ provider }) =>
              globalThis.__HERSPACE_DEV__ ||
              services.some(
                (s) =>
                  s.availability !== 'unavailable' &&
                  s.purpose ===
                    {
                      box: 'box',
                      deepgram: 'voice',
                      workos: 'audit',
                      llm: 'model',
                      pinecone: 'memory',
                    }[provider],
              ),
          )
          .map(({ provider, mode }) => ({
            provider,
            mode,
          })),
        observedAt: clock().toISOString(),
        services,
        counts,
        dbBytes: pages * pageSize,
        connector_traces: store.traces.list({}, 40).map(publicTrace),
      });
    }
    if (globalThis.__HERSPACE_DEV__ && key === 'POST /api/demo/load-persona') {
      if (!demo) throw new HTTPError(403, 'Demo profiles are disabled.');
      const { persona } = z
        .strictObject({ persona: z.enum(['amara', 'nadia']) })
        .parse(await readJson());
      const { profile, now } = await runtime.forProfile(persona);
      res.setHeader(
        'Set-Cookie',
        `herspace_persona=${persona}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
      );
      return sendJson(res, state(profile, now, authority?.device.id));
    }
    const id =
      globalThis.__HERSPACE_DEV__ && demo
        ? cookie(req, 'herspace_persona') === 'nadia'
          ? 'nadia'
          : 'amara'
        : 'owner';
    const owner = await runtime.forProfile(id);
    const scope = {
      ...owner,
      queueMemory: owner.memory.preview
        ? undefined
        : () => {
            res.once('finish', requestMemory);
          },
    };
    if (key === 'GET /api/state' && !owner.memory.preview) res.once('finish', requestMemory);
    authority?.check();
    const { profile, now, box, memory } = scope;
    if (globalThis.__HERSPACE_DEV__ && key === 'POST /api/cron/tick') {
      const { simulate } = z
        .strictObject({ simulate: z.boolean().optional() })
        .parse(await readJson());
      if (!simulate) return sendJson(res, { delivered: tick(id) });
      if (!demo) throw new HTTPError(403, 'Demo check-ins are disabled.');
      const timestamp = now.toISOString();
      const reminder = store.reminders.create({
        id: randomUUID(),
        profile_id: id,
        kind: 'gentle_checkin',
        title: 'How are you feeling?',
        message: 'Take a moment to check in with yourself.',
        due_at: timestamp,
        created_at: timestamp,
        delivered_at: timestamp,
        status: 'delivered',
      });
      events.emit({ type: 'reminder_due', profileId: id, reminder });
      return sendJson(res, { delivered: [reminder] });
    }
    if (globalThis.__HERSPACE_DEV__ && key === 'POST /api/sprite/verify-box-guard') {
      if (gate) throw new HTTPError(403, 'This check requires a dedicated test environment.');
      return sendJson(res, await box.verifyDeleteProtection());
    }
    const write = async <T>(
      action: (
        context: typeof scope,
        data: unknown,
        capture?: ReturnType<typeof capturedWrite>['capture'],
      ) => T,
    ) => {
      const { data, capture } = capturedWrite(req, await readJson(), now);
      const response = await action({ ...scope, profile: store.profiles.get(id)! }, data, capture);
      schedule(id);
      return response;
    };
    if (path === '/api/inbox' || path.startsWith('/api/inbox/')) {
      const audience = {
        device: authority?.device.id ?? '',
        environment: gate?.environment ?? id,
        activity: authority?.activity,
      };
      if (!authority && !globalThis.__HERSPACE_DEV__)
        throw new HTTPError(403, 'Sign in to open updates.');
      if (key === 'PUT /api/inbox/preferences')
        return sendJson(
          res,
          await write((ctx, data, capture) => {
            authority?.check();
            return setPreference({ ...ctx, now: clock() }, data, capture);
          }),
        );
      const upcoming = () => {
        authority?.check();
        tick(id);
        authority?.check();
        return { ...scope, now: clock(), profile: store.profiles.get(id)! };
      };
      if (key === 'GET /api/inbox')
        return sendJson(res, openInbox(upcoming(), audience, searchParams));
      if (key === 'POST /api/inbox/resolve') {
        const data = await readJson();
        return sendJson(res, resolveAlert(upcoming(), audience, data));
      }
      const alertId = path.match(/^\/api\/inbox\/([a-f0-9-]{36})\/action$/)?.[1];
      if (req.method === 'POST' && alertId)
        return sendJson(
          res,
          await write((_ctx, data, capture) =>
            actOnAlert(upcoming(), audience, alertId, data, capture),
          ),
        );
      throw new HTTPError(404, 'Unknown update.');
    }
    if (key === 'POST /api/safety/read') {
      const input = z.strictObject({ id: z.uuid() }).parse(await readJson());
      authority?.check();
      if (!readNotice(db, id, input.id, clock()))
        throw new HTTPError(409, 'There is newer guidance. Read it before continuing.');
      schedule(id);
      events.emit({ type: 'safety_read', profileId: id });
      return sendJson(res, { id: input.id, read: true });
    }
    if (key === 'POST /api/reminders/applied') {
      if (!authority) throw new HTTPError(403, 'Pair this device before applying a schedule.');
      const report = z
        .strictObject({
          revision: z.int().positive(),
          permission: z.enum(['granted', 'denied', 'unavailable']),
          registered: z.array(z.uuid()).max(deviceCapacity).optional(),
        })
        .safeParse(await readJson());
      if (!report.success)
        throw new HTTPError(422, 'Check the reminder count and device settings.');
      const { revision, permission, registered } = report.data;
      authority.check();
      const at = clock();
      const current = scheduleFor(store, store.profiles.get(id)!, at, events);
      if (!recordDevicePlan(db, id, authority.device.id, at, revision, permission, registered))
        throw new HTTPError(409, 'Refresh the reminder schedule before applying it.');
      return sendJson(res, {
        revision,
        permission,
        deviceDelivery: 'unknown',
        ...(registered
          ? {
              coverage: coverageFor(
                devicePlan(current, authority.device.id),
                at.getTime(),
                registered,
              ),
            }
          : {}),
      });
    }
    if (key === 'GET /api/vault/brief-sources')
      return sendJson(res, briefSources(scope, searchParams));
    if (key === 'GET /api/appointments') return sendJson(res, listAppointments(scope));
    const appointmentId = path.match(/^\/api\/appointments\/([a-f0-9-]{36})$/)?.[1];
    if (key === 'POST /api/appointments' || (req.method === 'PATCH' && appointmentId)) {
      return sendJson(
        res,
        await write((ctx, body, capture) => {
          authority?.check();
          return saveAppointment(
            { ...ctx, now: clock() },
            appointmentId,
            req.headers['if-match'],
            body,
            capture,
          );
        }),
      );
    }
    if (key === 'GET /api/patterns')
      return sendJson(res, patterns(scope, searchParams, gate?.environment ?? id));
    const patternId = path.match(/^\/api\/patterns\/([a-f0-9]{64})$/)?.[1];
    if (patternId && req.method === 'PATCH')
      return sendJson(
        res,
        await write((ctx, data, capture) => {
          authority?.check();
          return decidePattern(
            { ...ctx, now: clock() },
            gate?.environment ?? id,
            searchParams,
            patternId,
            data,
            capture,
            req.headers['if-match'],
          );
        }),
      );
    const conversation = path.match(
      /^\/api\/conversations\/([a-f0-9-]{36})\/(transcript|reply|review)$/,
    );
    if (conversation && req.method === (conversation[2] === 'transcript' ? 'PATCH' : 'POST')) {
      const message = z.uuid().parse(conversation[1]);
      const expected = req.headers['if-match'];
      const body = await readJson();
      const result =
        conversation[2] === 'reply'
          ? await submitCorrection(scope, message, expected, body)
          : reviseMessage(scope, message, expected, body, conversation[2] === 'review');
      schedule(id);
      return sendJson(res, result);
    }
    if (key === 'GET /api/history')
      return sendJson(res, history(scope, searchParams, gate?.environment));
    const edit = path.match(/^\/api\/history\/([^/]+)\/([^/]+)$/);
    if (edit && req.method === 'GET') {
      const entryId = decodeURIComponent(edit[2]!);
      if (searchParams.has('urgentReceipt')) {
        if (
          edit[1] !== 'log' ||
          searchParams.size !== 1 ||
          searchParams.get('urgentReceipt') !== '1'
        )
          throw new HTTPError(400, 'Choose the original check-in.');
        return sendJson(res, urgentLogReceipt(scope, entryId));
      }
      const kind =
        rights && edit[1] === 'entry'
          ? String(
              db
                .prepare(
                  'SELECT kind FROM entry_sources WHERE profile_id=? AND source_id=? AND removed_at IS NULL',
                )
                .get(id, entryId)?.kind,
            )
          : edit[1]!;
      const item = historyEntry(scope, kind, entryId, searchParams.get('version'));
      sendJson(res, item);
      if (
        kind === 'log' &&
        !searchParams.has('version') &&
        res.statusCode === 200 &&
        res.writableEnded
      )
        noteRead(db, entryId);
      return;
    }
    if (edit && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const body = await readJson();
      const operation = rights && req.method === 'DELETE' ? verifiedRemoval() : undefined;
      if (operation && rights) {
        const { cleanup } = z
          .strictObject({ confirm: z.literal(true), cleanup: z.boolean() })
          .parse(body);
        const prior = rights.previousEntry(operation, decodeURIComponent(edit[2]!), cleanup);
        if (prior)
          return sendJson(res, {
            removed: true,
            removal: prior,
            state: state(store.profiles.get(id)!, now, authority?.device.id),
          });
      }
      const result = await changeHistory(
        { ...scope, profile: store.profiles.get(id)! },
        edit[1]!,
        decodeURIComponent(edit[2]!),
        body,
        req.headers['if-match'],
        req.method === 'DELETE',
        rights
          ? { ledger: rights.ledger, environment: rights.environment, operation }
          : gate && options.removalLedger
            ? { environment: gate.environment, ledger: options.removalLedger }
            : undefined,
        req.method === 'PATCH' ? req.headers['idempotency-key'] : undefined,
      );
      return sendJson(res, {
        ...result,
        state: state(store.profiles.get(id)!, now, authority?.device.id),
      });
    }
    const reviewId = path.match(/^\/api\/vault\/records\/([^/]+)\/review$/)?.[1];
    if (req.method === 'POST' && reviewId) {
      const input = await readJson();
      const original = store.records.get(reviewId);
      if (original?.profile_id === id && box.space && consent.allows('box')) {
        checkRevision(reviewFor(store, original).revision, req.headers['if-match']);
        await checkBoxReview(store, box.space, original, now, () =>
          events.emit({ type: 'vault_synced', profileId: id, count: 1 }),
        );
        authority?.check();
      }
      const review = await reviewRecord(scope, reviewId, input, req.headers['if-match']);
      events.emit({ type: 'vault_synced', profileId: id, count: 1 });
      return sendJson(res, review);
    }
    const episodeId = path.match(/^\/api\/pregnancies\/([^/]+)$/)?.[1];
    if (req.method === 'PATCH' && episodeId) {
      const updated = modifyPregnancy(scope, episodeId, await readJson(), req.headers['if-match']);
      return sendJson(res, state(updated, now, authority?.device.id));
    }
    const historyPurpose = path.match(/^\/api\/consents\/([^/]+)\/history$/)?.[1];
    if (req.method === 'GET' && historyPurpose) {
      const before = z
        .array(
          z
            .string()
            .regex(/^[1-9]\d*$/)
            .transform(Number)
            .pipe(z.int().positive()),
        )
        .max(1)
        .parse(searchParams.getAll('before'))[0];
      return sendJson(res, consent.history(consentPurpose.parse(historyPurpose), before));
    }
    const purpose = path.match(/^\/api\/consents\/([^/]+)$/)?.[1];
    if (req.method === 'PUT' && purpose) {
      const body = z
        .strictObject({
          granted: z.boolean(),
          version: z.number().int().positive(),
          onlyIfUndecided: z.literal(true).optional(),
          approval: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .parse(await readJson());
      const consents = consent.decide(
        consentPurpose.parse(purpose),
        body.granted,
        body.version,
        body.approval,
        body.onlyIfUndecided,
      );
      // Changing speech alone must not invalidate the assessed text waiting for playback.
      schedule(id, purpose !== 'voice');
      events.emit({ type: 'consents_changed', profileId: id });
      return sendJson(res, { consents });
    }
    switch (key) {
      case 'GET /api/consents':
        return sendJson(res, { consents: consent.list() });
      case 'GET /api/state': {
        const snapshot = state(profile, now, authority?.device.id);
        sendJson(res, snapshot);
        if (snapshot.todayLog && res.statusCode === 200 && res.writableEnded)
          noteRead(db, snapshot.todayLog.id);
        return;
      }
      case 'PUT /api/profile/setup': {
        if (!authority) throw new HTTPError(403, 'Pair this device before setting up.');
        const { value, receipt } = await write(setUpProfile);
        return sendJson(res, { ...state(value, now, authority?.device.id), receipt });
      }
      case 'PATCH /api/profile': {
        const body = await readJson();
        const updated = changeProfile({ ...scope, profile: store.profiles.get(id)! }, body);
        return sendJson(res, state(updated, now, authority?.device.id));
      }
      case 'POST /api/pregnancies': {
        const { value, receipt } = await write(startPregnancy);
        return sendJson(res, { ...state(value, now, authority?.device.id), receipt });
      }
      case 'POST /api/periods':
        return sendJson(res, await write(savePeriod));
      case 'POST /api/logs':
        return sendJson(res, await write(saveLog));
      case 'POST /api/companion/chat': {
        const input = z
          .strictObject({
            text: z.string().trim().min(1).max(4000),
            minimumLevel: z.enum(['normal', 'caution', 'urgent']).optional(),
            spoken: z.boolean().optional(),
          })
          .parse(await readJson());
        const result = await companionTurn(scope, store.profiles.get(id)!, input, now);
        schedule(id);
        return sendJson(res, result);
      }
      case 'POST /api/companion/voice': {
        consent.require('voice');
        if (openNotice(db, id))
          throw new HTTPError(409, 'Read the urgent guidance before recording.');
        const { bytes, mimeType, form } = await multipart(req, 'audio', audioLimit - 1);
        authority?.check();
        const previewTranscript =
          globalThis.__HERSPACE_DEV__ && mode === 'preview' && demo
            ? z
                .string()
                .trim()
                .min(1)
                .max(4000)
                .optional()
                .parse(form.get('previewTranscript') ?? undefined)
            : undefined;
        const result = await companionTurn(
          scope,
          store.profiles.get(id)!,
          globalThis.__HERSPACE_DEV__
            ? { bytes, mimeType, previewTranscript }
            : { bytes, mimeType, spoken: form.get('spoken') === '1' },
          now,
        );
        schedule(id);
        return sendJson(res, result);
      }
      case 'GET /api/relief/catalog': {
        if (openNotice(db, id)) return sendJson(res, { activities: [] });
        const activities = await careCatalog(
          { store, consent, memory },
          contextFor(store, profile, now),
          clock,
        );
        authority?.check();
        return sendJson(res, { activities });
      }
      case 'POST /api/relief/sessions':
        return sendJson(
          res,
          await write((context, data, capture) => {
            authority?.check();
            return reliefSession(
              { ...context, now: clock() },
              data,
              capture,
              authority?.device.id ?? '',
            );
          }),
        );
      case 'GET /api/vault/original': {
        const { data, extension } = readOriginal(store, id, searchParams);
        authority?.check();
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'private, no-store',
          'Content-Disposition': 'attachment; filename="herspace-report.' + extension + '"',
          'Content-Length': data.length,
        });
        res.end(data);
        return;
      }
      case 'GET /api/vault/records': {
        const recordId = searchParams.get('id');
        if (recordId !== null) {
          const record = store.records.get(recordId);
          if (!record || record.profile_id !== id) throw new HTTPError(404, 'Record unavailable.');
          const text = record.extracted_text;
          if (record.record_kind === 'visit_brief') {
            const file = readBriefFile(db, record);
            authority?.check();
            if (searchParams.get('includePdf') !== '1') return sendJson(res, { text });
            return sendJson(res, {
              text,
              pdfBase64: file?.pdf?.toString('base64') ?? null,
              destination: file?.destination ?? null,
              outdated: !!file?.outdated,
              delivery: globalThis.__HERSPACE_DEV__
                ? undefined
                : deliveryStatus(db, record, consent.allows('box') ? box.space : undefined),
            });
          }
          const { revision, sourceVersion, reviewStatus, decisions, reviewedAt, provenance } =
            reviewFor(store, record);
          return sendJson(res, {
            text,
            revision,
            sourceVersion,
            reviewStatus,
            decisions,
            reviewedAt,
            provenance,
            boxSource: sourceInfo(store, record),
            ...locateValues(store, record, sourceVersion),
            sharing: reviewSharing(store, record, consent),
            permissions: reviewPermissions(consent, record.id, sourceVersion, revision),
            extracted: record.biomarkers_json,
          });
        }
        return sendJson(res, { records: contextFor(store, profile, now).records });
      }
      case 'POST /api/vault/pause-box': {
        if (!authority || !box.space)
          throw new HTTPError(403, 'Confirm your private account first.');
        z.strictObject({}).parse(await readJson());
        const current = consent.list().find((c) => c.purpose === 'box')!;
        if (current.permission === 'allowed' || current.permission === 'review') {
          consent.decide('box', false, current.version);
          events.emit({ type: 'consents_changed', profileId: id });
        }
        return sendJson(res, { paused: !consent.allows('box') });
      }
      case 'GET /api/vault/box': {
        consent.require('box');
        if (!box.space) throw new HTTPError(403, 'A verified personal account is required.');
        return sendJson(res, {
          account: box.space.identity().account,
          selected: box.space.location(),
        });
      }
      case 'POST /api/vault/folders': {
        consent.require('box');
        if (!box.space) throw new HTTPError(403, 'A verified personal account is required.');
        const chosen = await box.space.choose(await readJson());
        events.emit({ type: 'vault_synced', profileId: id, count: 0 });
        return sendJson(res, chosen);
      }
      case 'POST /api/vault/import': {
        consent.require('box');
        const changed = () => events.emit({ type: 'vault_synced', profileId: id, count: 0 });
        const imported = await importBox(store, box, await readJson(), now, changed, () => {
          authority?.check();
          consent.require('box');
        });
        consent.require('box');
        if (!imported.replayed) events.emit({ type: 'vault_synced', profileId: id, count: 1 });
        return sendJson(res, {
          replayed: imported.replayed,
          record: recordView(store, imported.record),
        });
      }
      case 'POST /api/vault/sync': {
        consent.require('box');
        if (!globalThis.__HERSPACE_DEV__) {
          if (!box.space) throw new HTTPError(403, 'A verified personal account is required.');
          z.strictObject({}).parse(await readJson());
          const result = await browseBox(store, box.space, now);
          consent.require('box');
          if (result.invalidated)
            events.emit({ type: 'vault_synced', profileId: id, count: result.invalidated });
          return sendJson(res, { ...result, records: contextFor(store, profile, now).records });
        }
        const records = await syncRecords(store, box, id, now);
        for (const record of records)
          if (
            globalThis.__HERSPACE_DEV__ &&
            consent.demonstration &&
            record.record_kind !== 'visit_brief' &&
            !record.pinecone_synced
          )
            await indexRecord(store, memory, record);
        events.emit({ type: 'vault_synced', profileId: id, count: records.length });
        return sendJson(res, {
          count: records.length,
          records: contextFor(store, profile, now).records,
        });
      }
      case 'POST /api/vault/local':
      case 'POST /api/vault/upload': {
        const local = path === '/api/vault/local';
        const check = () => {
          authority?.check();
          if (!local) consent.require('box');
        };
        check();
        const { filename, bytes, mimeType } = await multipart(req, 'file', maxBoxUpload);
        check();
        if (local || !globalThis.__HERSPACE_DEV__) {
          if (!documentType(filename, mimeType))
            throw new HTTPError(
              415,
              'Choose a searchable PDF, text or Markdown report with the matching file type.',
            );
          const parsed = await extractRecord(filename, bytes);
          check();
          const saved = local
            ? savePrivate(store, id, filename, parsed, bytes, now)
            : await uploadVerified(
                store,
                box,
                req.headers['if-match'],
                filename,
                bytes,
                parsed,
                check,
              );
          if (!saved.replayed) events.emit({ type: 'vault_synced', profileId: id, count: 1 });
          return sendJson(res, {
            replayed: saved.replayed,
            record: recordView(store, saved.record),
          });
        }
        const record = await uploadRecord(store, box, id, now, filename, bytes);
        if (globalThis.__HERSPACE_DEV__ && demo && consent.demonstration)
          await verifyFixture(store, record, now);
        const indexed =
          globalThis.__HERSPACE_DEV__ && consent.demonstration
            ? await indexRecord(store, memory, record)
            : record;
        events.emit({ type: 'vault_synced', profileId: id, count: 1 });
        return sendJson(res, { record: recordView(store, indexed) });
      }
      case 'POST /api/vault/visit-brief': {
        const request = z.record(z.string(), z.unknown()).parse(await readJson());
        authority?.check();
        const prepared =
          'action' in request
            ? await appointmentBrief(scope, request, () => authority?.check())
            : undefined;
        if (prepared?.preview) {
          if (prepared.safety.level === 'urgent') {
            schedule(id);
            events.emit({ type: 'safety_alert', profileId: id, safety: prepared.safety });
          }
          return sendJson(res, prepared);
        }
        const transfer = z
          .union([
            z.strictObject({ verifyBox: z.literal(true), previewId: z.uuid() }),
            z.strictObject({
              saveToBox: z
                .boolean()
                .default(demo && globalThis.__HERSPACE_DEV__ && consent.demonstration),
              previewId: z.uuid().optional(),
            }),
          ])
          .parse(prepared ? { saveToBox: false } : request);
        const { previewId } = transfer;
        const verifyOnly = 'verifyBox' in transfer;
        const saveToBox = !verifyOnly && transfer.saveToBox;
        if (verifyOnly && globalThis.__HERSPACE_DEV__)
          throw new HTTPError(409, 'Use your personal account to check saved copies.');
        if (saveToBox || verifyOnly) consent.require('box');
        if (saveToBox && !previewId && !demo)
          throw new HTTPError(422, 'Review a local preview and select it to share with Box.');
        if (!saveToBox && !verifyOnly && previewId)
          throw new HTTPError(422, 'Choose an existing preview only when saving to Box.');
        const previouslySaved =
          prepared?.replayed ||
          (previewId &&
            db
              .prepare(
                "SELECT 1 FROM brief_files WHERE profile_id=? AND source_id=? AND destination='box'",
              )
              .get(id, previewId));
        const { record, markdown, pdf, destination } =
          prepared ??
          (previewId
            ? globalThis.__HERSPACE_DEV__
              ? await confirmBrief(store, box, id, previewId)
              : await savePair(
                  store,
                  box,
                  previewId,
                  req.headers['if-match'],
                  () => {
                    authority?.check();
                    consent.require('box');
                  },
                  () => events.emit({ type: 'history_changed', profileId: id }),
                  verifyOnly,
                )
            : await generateVisitBrief(
                store,
                saveToBox ? box : undefined,
                store.profiles.get(id)!,
                now,
              ));
        if (verifyOnly) events.emit({ type: 'history_changed', profileId: id });
        else if (!prepared?.replayed)
          events.emit({ type: 'brief_ready', profileId: id, id: record.id });
        if (globalThis.__HERSPACE_DEV__)
          await access.audit('vault.brief_generated', now).catch(() => undefined);
        else if (
          !verifyOnly &&
          consent.allows('audit') &&
          !previouslySaved &&
          (destination === 'local' || destination === 'box')
        ) {
          void track(
            runtime
              .audit(destination === 'local' ? 'resource.created' : 'resource.saved', record.id)
              .then(() => events.emit({ type: 'consents_changed', profileId: id }))
              .catch(() => consent.report('workos', false)),
          );
        }
        return sendJson(res, {
          record: { ...record, ...recordView(store, record) },
          ...(verifyOnly ? { verifiedBox: true } : {}),
          delivery: globalThis.__HERSPACE_DEV__
            ? undefined
            : deliveryStatus(db, record, consent.allows('box') ? box.space : undefined),
          markdown,
          destination,
          pdfBase64: pdf.toString('base64'),
        });
      }
      case 'GET /api/events': {
        authority?.watch(res);
        const day = localTime(now, profile.timezone).date;
        streams.add(res);
        res.once('close', () => streams.delete(res));
        return streamEvents(
          events,
          id,
          res,
          authority?.check,
          searchParams.get('schedule') === '1',
          searchParams.get('tracking') === '1'
            ? Number(
                db
                  .prepare('SELECT tracking_revision FROM schedule_versions WHERE profile_id=?')
                  .get(id)?.tracking_revision ?? 0,
              )
            : undefined,
          authority && searchParams.get('calendar') === '1'
            ? calendarStamp(
                authority.device.id,
                cycleFor(store, profile, day, trackingFor(store, profile, day)),
              )
            : undefined,
        );
      }

      default: {
        const match = path.match(/^\/api\/reminders\/([^/]+)\/ack$/);
        if (req.method === 'POST' && match)
          return sendJson(
            res,
            await write((context, data, capture) =>
              acknowledge(context, decodeURIComponent(match[1]!), data, capture),
            ),
          );
        throw new HTTPError(404, 'Unknown route.');
      }
    }
  }
  const outstanding = new Set<Promise<void>>();
  const personalWork = new Set<Promise<void>>();
  function track(work: Promise<void>, personal = true) {
    outstanding.add(work);
    if (personal) personalWork.add(work);
    return work.finally(() => {
      outstanding.delete(work);
      personalWork.delete(work);
    });
  }
  const handle = (req: IncomingMessage, res: ServerResponse) =>
    track(
      route(req, res).catch((error) => sendError(res, error)),
      !req.url?.startsWith('/internal/'),
    );
  const server = createServer(handle);
  let dataVersion = db.prepare('PRAGMA data_version').get()?.data_version;
  const external = !globalThis.__HERSPACE_DEV__
    ? setInterval(() => {
        if (!events.size || !gate?.active?.()) return;
        const now = db.prepare('PRAGMA data_version').get()?.data_version;
        if (now === dataVersion) return;
        dataVersion = now;
        const row = db
          .prepare("SELECT revision FROM schedule_versions WHERE profile_id='owner'")
          .get();
        if (row)
          events.emit({
            type: 'schedule_changed',
            profileId: 'owner',
            revision: Number(row.revision),
          });
        events.emit({ type: 'history_changed', profileId: 'owner' });
      }, 2000).unref()
    : undefined;
  let indexing = false,
    stopping = false,
    more = false;
  function requestMemory() {
    if (
      stopping ||
      !gate?.active?.() ||
      !gate.providers?.pinecone ||
      openNotice(db, 'owner') ||
      !store.profiles.get('owner')
    )
      return;
    const due =
      db.prepare(`SELECT 1 FROM provider_jobs j JOIN entry_sources s USING(profile_id,source_id,revision)
      WHERE j.profile_id='owner' AND j.destination='memory' AND j.status IN ('pending','sending','uncertain','retry') AND
      (j.next_at IS NULL OR j.next_at<=?) AND (j.lease_until IS NULL OR j.lease_until<=?) AND s.removed_at IS NULL LIMIT 1`);
    const now = clock().toISOString();
    if (!due.get(now, now)) return;
    if (indexing) {
      more = true;
      return;
    }
    indexing = true;
    const run = async () => {
      try {
        do {
          more = false;
          const count = await consent.run(async () => {
            if (!consent.allows('memory')) return 0;
            return drainMemory(await runtime.forProfile('owner'));
          });
          if (count && gate?.active?.())
            events.emit({ type: 'consents_changed', profileId: 'owner' });
        } while (more && !stopping && gate?.active?.());
      } finally {
        indexing = false;
      }
    };
    void track(run().catch(() => consent.report('pinecone', false)));
  }
  const timer = setInterval(() => {
    if (gate?.active && !gate.active()) return;
    const profiles =
      globalThis.__HERSPACE_DEV__ && demo ? (['amara', 'nadia'] as const) : (['owner'] as const);
    for (const id of profiles) {
      try {
        tick(id);
      } catch {
        console.error('Scheduled preparation could not be reconciled.');
        continue;
      }
      if (!runtime.memory.preview) requestMemory();
      else if (
        globalThis.__HERSPACE_DEV__ &&
        store.profiles.get(id) &&
        db
          .prepare(
            "SELECT 1 FROM provider_jobs WHERE profile_id=? AND status IN ('pending','sending','uncertain','retry') LIMIT 1",
          )
          .get(id)
      ) {
        void track(
          consent
            .run(async () => {
              await drainMemory(await runtime.forProfile(id));
            })
            .catch(() => consent.report('pinecone', false)),
        );
      }
    }
  }, 60000);
  timer.unref();
  async function close() {
    stopping = true;
    clearInterval(timer);
    clearInterval(external);
    for (const response of streams) response.end();
    const draining = server.listening
      ? new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
      : Promise.resolve();
    await draining;
    await Promise.allSettled(outstanding);
  }
  return { server, close, events, handle, removeMemory: runtime.removeMemory };
}
