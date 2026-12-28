import { nativeOrigin } from './native.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { dashboard } from '../agent/context.js';
import { companionTurn } from '../agent/orchestrator.js';
import { loadConfig } from '../config.js';
import type { Persona } from '../demo/personas.js';
import { previewSilence } from '../domain/preview-audio.js';
import { saveLog } from '../server/actions.js';
import { HTTPError, jsonBody, sendJson } from '../server/http.js';
import { createRuntime } from '../server/runtime.js';
import { openDatabase } from '../storage/db.js';
import { cookie, digest, setCookie, token } from './sessions.js';

const visitorCookie = '__Host-herspace_sample';
const lifetime = 1800;
function sampleKey(req: IncomingMessage) {
  const value = nativeOrigin(req) ? req.headers['x-herspace-sample'] : cookie(req, visitorCookie);
  return typeof value === 'string' ? value : undefined;
}
const persona = z.enum(['amara', 'nadia']);
type Visit = {
  id: string;
  persona: Persona;
  db: ReturnType<typeof openDatabase>;
  runtime: ReturnType<typeof createRuntime>;
  until: number;
  busy: boolean;
};

export class SampleSessions {
  private visitors = new Map<string, Visit>();
  constructor(private clock: () => Date) {}
  private get(req: IncomingMessage) {
    const key = digest(sampleKey(req) ?? '');
    const visit = this.visitors.get(key);
    if (visit && visit.until <= this.clock().getTime()) {
      if (!visit.busy) this.remove(key, visit);
      return undefined;
    }
    return visit;
  }
  active(req: IncomingMessage) {
    return !!this.get(req);
  }
  private remove(key: string, visit: Visit) {
    this.visitors.delete(key);
    visit.db.close();
  }
  prune() {
    for (const [key, visit] of this.visitors)
      if (!visit.busy && visit.until <= this.clock().getTime()) this.remove(key, visit);
  }
  async handle(req: IncomingMessage, res: ServerResponse, path: string) {
    const key = req.method + ' ' + path;
    if (
      ![
        'GET /api/sample/state',
        'POST /api/sample/start',
        'POST /api/sample/reset',
        'POST /api/sample/exit',
        'POST /api/sample/action',
      ].includes(key)
    )
      throw new HTTPError(404, 'Unknown sample action.');
    const raw = req.method === 'POST' ? await jsonBody(req) : {};
    let visitor = this.get(req);
    if (visitor?.busy) throw new HTTPError(409, 'Please wait for the current sample action.');
    if (key === 'POST /api/sample/exit') {
      z.strictObject({}).parse(raw);
      if (visitor) this.remove(digest(sampleKey(req)!), visitor);
      if (!nativeOrigin(req)) setCookie(res, visitorCookie, '', 0);
      return sendJson(res, { exited: true });
    }
    if (key === 'POST /api/sample/start' || key === 'POST /api/sample/reset') {
      const input = z.strictObject({ persona: persona.optional() }).parse(raw);
      if (visitor) this.remove(digest(sampleKey(req)!), visitor);
      if (this.visitors.size >= 64)
        throw new HTTPError(503, 'The sample is busy. Please retry later.');
      const secret = token();
      const db = openDatabase(':memory:');
      const runtime = createRuntime({
        db,
        config: loadConfig({ HERSPACE_CONNECTOR_MODE: 'preview', HERSPACE_DEMO_MODE: 'true' }),
        clock: this.clock,
        env: {},
      });
      visitor = {
        db,
        runtime,
        id: randomUUID(),
        persona: input.persona ?? visitor?.persona ?? 'amara',
        until: this.clock().getTime() + lifetime * 1000,
        busy: false,
      };
      this.visitors.set(digest(secret), visitor);
      if (nativeOrigin(req)) res.setHeader('X-HerSpace-Sample', secret);
      else setCookie(res, visitorCookie, secret, lifetime);
    }
    if (!visitor) throw new HTTPError(401, 'Choose a sample to begin.');
    visitor.busy = true;
    try {
      let scope = await visitor.runtime.forProfile(visitor.persona);
      if (key === 'POST /api/sample/action') {
        const { preset } = z
          .strictObject({
            preset: z.enum([
              'amara',
              'nadia',
              'check-in',
              'voice',
              'document',
              'message',
              'movement',
              'urgent',
            ]),
          })
          .parse(raw);
        if (preset === 'amara' || preset === 'nadia') {
          visitor.persona = preset;
          scope = await visitor.runtime.forProfile(visitor.persona);
        } else if (preset === 'voice') {
          await companionTurn(
            scope,
            scope.profile,
            {
              bytes: previewSilence(),
              mimeType: 'audio/wav',
              previewTranscript: 'What helped my back last time?',
            },
            scope.now,
          );
        } else if (preset === 'document') {
          await companionTurn(
            scope,
            scope.profile,
            { text: 'What can I ask about the report in my vault?' },
            scope.now,
          );
        } else if (preset === 'message') {
          await companionTurn(
            scope,
            scope.profile,
            { text: 'What helped my cramps last time?' },
            scope.now,
          );
        } else if (preset === 'movement') {
          await saveLog(scope, { fetal_kicks: 1 });
        } else if (preset === 'urgent') {
          await saveLog(scope, { symptoms: ['chest_pain'] });
        } else {
          await saveLog(scope, { mood: 'calm', pain_level: 3, symptoms: ['lower_back_pain'] });
        }
      }
      return sendJson(res, {
        ...dashboard(scope.store, scope.profile, scope.now),
        mode: 'preview',
        demo: true,
        sample: true,
        scope: visitor.id,
      });
    } finally {
      visitor.busy = false;
    }
  }
  close() {
    for (const [key, visit] of this.visitors) this.remove(key, visit);
  }
}
