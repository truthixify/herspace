import { documentAudit } from '../connectors/audit.js';
import { verifyFixture } from '../vault/review.js';
import { ConsentLedger } from '../domain/consent.js';
import type { PersonalGate } from '../access/sessions.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config.js';
import { indexRecord, logMemory, outcomeMemory, remember } from '../agent/memory.js';
import { BoxVaultClient } from '../connectors/box.js';
import { DeepgramVoiceClient } from '../connectors/deepgram.js';
import { SpritesConnectorClient } from '../connectors/gateway.js';
import { PineconeMemoryClient } from '../connectors/pinecone.js';
import { CompanionModel } from '../connectors/llm.js';
import { WorkOSAccess } from '../connectors/workos.js';
import { ensureProfile, type Owner } from '../demo/personas.js';
import { EventBus } from '../domain/events.js';
import { repositories } from '../storage/repositories.js';
import { syncRecords } from '../vault/records.js';

export interface Options {
  internal?: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    consent: ConsentLedger,
  ) => Promise<void>;
  removalLedger?: import('../access/removals.js').RemovalLedger;
  db: DatabaseSync;
  gate?: PersonalGate;
  config: Config;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  clock?: () => Date;
  webRoot?: string;
}

export function createRuntime(options: Options) {
  const { db, config, gate } = options;
  const clock = globalThis.__HERSPACE_DEV__ && options.clock ? options.clock : () => new Date();
  const fetchImpl = globalThis.__HERSPACE_DEV__ ? options.fetchImpl : undefined;
  const consent = new ConsentLedger(db, config, gate, clock);
  const gateway = new SpritesConnectorClient(config, db, fetchImpl, consent, gate);
  const demo =
    globalThis.__HERSPACE_DEV__ &&
    !gate &&
    (config.HERSPACE_DEMO_MODE === undefined
      ? gateway.preview
      : config.HERSPACE_DEMO_MODE === 'true');
  const memory = new PineconeMemoryClient(gateway, gate?.environment);
  const store = repositories(db);
  const events = new EventBus();
  const access = new WorkOSAccess(gateway);
  const services = {
    db,
    store,
    events,
    consent,
    access,
    memory,
    model: new CompanionModel(gateway),
    voice: new DeepgramVoiceClient(gateway),
  };
  const boxes = new Map<Owner, Promise<BoxVaultClient>>();

  async function initialize(id: Owner) {
    const now = clock();
    const profile = globalThis.__HERSPACE_DEV__
      ? ensureProfile(db, id, now)
      : store.profiles.get('owner');
    if (!profile || profile.id !== id) throw new Error('The owner profile is unavailable.');
    const scope = { profile_id: id };
    const box = new BoxVaultClient(
      gateway,
      globalThis.__HERSPACE_DEV__ && id === 'nadia' ? 'ultrasound' : 'lab',
      db,
    );
    if (globalThis.__HERSPACE_DEV__ && gateway.preview && demo) {
      if (demo && !store.records.list(scope).length) await syncRecords(store, box, id, now);
      for (const session of store.sessions.list(scope)) {
        if (session.completed_at) await remember(memory, outcomeMemory(session));
      }
      for (const log of store.logs.list(scope)) {
        if (store.conversations.get('checkin-' + log.id)?.safety_level !== 'urgent')
          await remember(memory, logMemory(log, profile.mode === 'pregnancy'));
      }
      for (const record of store.records.list(scope)) {
        if (record.record_kind !== 'visit_brief') {
          await verifyFixture(store, record, now);
          await indexRecord(store, memory, record);
        }
      }
    }
    return box;
  }

  async function forProfile(id: Owner) {
    const box = boxes.get(id) ?? initialize(id);
    boxes.set(id, box);
    try {
      const client = await box;
      const profile = store.profiles.get(id)!;
      return { ...services, box: client, profile, now: clock() };
    } catch (error) {
      boxes.delete(id);
      throw error;
    }
  }
  const removeMemory = (environment: string, ids: string[]) => {
    if (!gate || gate.environment !== environment) throw new Error('Check the owner binding.');
    return memory.removeAuthorizedSources(
      new SpritesConnectorClient(config, db, fetchImpl, undefined, gate),
      environment,
      ids,
    );
  };
  return {
    ...services,
    demo,
    forProfile,
    clock,
    removeMemory,
    audit: (action: 'resource.created' | 'resource.saved', source: string) =>
      documentAudit(db, gateway, action, source),
  };
}
