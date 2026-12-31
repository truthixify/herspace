import { noteExchange } from '../qualification/activity.js';
import { beginMeter } from '../personal/meters.js';
import type { PersonalGate } from '../access/sessions.js';
import type { ConsentLedger } from '../domain/consent.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config.js';
import type { Trace } from '../storage/repositories.js';
import { connectorIds, recordTrace } from './telemetry.js';
import { modelGateway } from './assignment.js';

type Provider = Trace['provider'];
type PreviewConnectorMode = () => Response | Promise<Response>;
interface GatewayRequest {
  provider: Provider;
  connectionId?: string;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: RequestInit['body'];
  timeoutMs?: number;
  signal?: AbortSignal;
  auditId?: string;
  indexVerification?: true;
  beforeSend?: () => void;
  preview?: PreviewConnectorMode;
}

const allowedHeaders = new Set([
  'content-type',
  'accept',
  'range',
  'x-pinecone-api-version',
  'anthropic-version',
]);
const publicSegments = new Set([
  '2.0',
  'api',
  'v1',
  'v2',
  'v1beta',
  'folders',
  'files',
  'items',
  'content',
  'upload',
  'listen',
  'speak',
  'indexes',
  'vectors',
  'query',
  'upsert',
  'records',
  'namespaces',
  'documents',
  'search',
  'chat',
  'completions',
  'messages',
  'models',
  'responses',
  'embed',
  'audit_logs',
  'events',
  'user_management',
  'sessions',
  'authenticate',
]);

function tracePath(provider: string, path: string) {
  const safe = path
    .split('?')[0]!
    .split('/')
    .map((part) => (publicSegments.has(part) ? part : ':id'));
  return [provider, ':connection', ...safe].join('/');
}

export function publicTrace(trace: Trace): Trace {
  if (globalThis.__HERSPACE_DEV__ && trace.outcome === 'preview_mock') return trace;
  const outcome = trace.status_code >= 200 && trace.status_code < 300 ? 'ok' : 'error';
  const path = trace.gateway_path.split('/');
  const method = ['GET', 'POST', 'DELETE'].includes(trace.method) ? trace.method : '—';
  return {
    ...trace,
    method,
    gateway_path: tracePath(trace.provider, path.slice(2).join('/')),
    outcome,
    note:
      outcome === 'ok'
        ? 'HTTP response only'
        : trace.status_code === 0
          ? 'No response'
          : 'Request failed',
  };
}

export class GatewayError extends Error {
  constructor(
    readonly provider: Provider,
    readonly status: number,
  ) {
    super(`${provider} connector unavailable (${status})`);
  }
}

export function requireSuccess(provider: Provider, response: Response) {
  if (!response.ok) throw new GatewayError(provider, response.status);
  return response;
}

function guarded(reply: Response, check: () => void) {
  if (!reply.body) return reply;
  const reader = reply.body.getReader();
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            check();
            const { value, done } = await reader.read();
            check();
            if (done) controller.close();
            else controller.enqueue(value);
          } catch (error) {
            controller.error(error);
            await reader.cancel().catch(() => undefined);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    ),
    { status: reply.status, headers: reply.headers },
  );
}
export class SpritesConnectorClient {
  constructor(
    readonly config: Config,
    private db: DatabaseSync,
    private fetchImpl: typeof fetch = fetch,
    readonly consent?: ConsentLedger,
    private gate?: PersonalGate,
  ) {}
  get preview() {
    return globalThis.__HERSPACE_DEV__ && this.config.HERSPACE_CONNECTOR_MODE === 'preview';
  }

  async request(input: GatewayRequest): Promise<Response> {
    const { provider, method, body } = input;
    const authorized = this.consent?.authorize(provider);
    const gatewayProvider =
      provider === 'llm'
        ? modelGateway(
            this.config.HERSPACE_LLM_PROVIDER,
            this.gate?.providers?.llm?.gatewayProvider,
          )
        : provider === 'workos'
          ? 'custom_api'
          : provider;
    const configured = connectorIds(this.config)[provider];
    const connection =
      input.connectionId ??
      configured ??
      (globalThis.__HERSPACE_DEV__ && this.preview ? 'preview' : undefined);
    if (!connection || !/^[\w-]+$/.test(connection) || (configured && configured !== connection))
      throw new Error('Invalid connector ID');
    const path = input.path.replace(/^\//, '');
    const [pathname, search] = path.split('?');
    if (
      !pathname ||
      pathname
        .split('/')
        .some((part) => !part || part === '.' || part === '..' || !/^[-\w.:]+$/.test(part)) ||
      /[\s#\\]/.test(path) ||
      /(?:^|&)(key|authorization|token|api_key)=/i.test(search ?? '')
    )
      throw new Error('Invalid connector path');
    const headers = new Headers();
    for (const [key, value] of Object.entries(input.headers ?? {})) {
      if (!allowedHeaders.has(key.toLowerCase())) throw new Error('Unsupported connector header');
      headers.set(key, value);
    }
    if (input.auditId) {
      if (
        provider !== 'workos' ||
        pathname !== 'audit_logs/events' ||
        method !== 'POST' ||
        !/^[-a-f0-9]{36}$/.test(input.auditId)
      )
        throw new Error('Invalid audit operation.');
      headers.set('idempotency-key', input.auditId);
    }
    const base = this.config.HERSPACE_GATEWAY_BASE_URL;
    const url = `${base}/${gatewayProvider}/${connection}/${path}`;
    if (!globalThis.__HERSPACE_DEV__ && !this.gate?.verifyConnector)
      throw new GatewayError(provider, 403);
    const verify = await this.gate?.verifyConnector?.(
      provider,
      gatewayProvider,
      connection,
      '/' + pathname,
    );
    const permitted = () => {
      verify?.();
      authorized?.();
      input.signal?.throwIfAborted();
    };
    permitted();
    if (input.beforeSend) {
      input.beforeSend();
      permitted();
    }
    const exchange = input.auditId ?? randomUUID();
    const finish = this.consent?.beginRequest(provider, input.timeoutMs ?? 30000, exchange);
    if (finish)
      noteExchange(
        this.db,
        exchange,
        provider === 'llm' ? this.config.HERSPACE_LLM_PROVIDER : gatewayProvider,
        pathname,
        search,
        input.indexVerification,
      );
    const started = performance.now();
    let response: Response | undefined;
    let delivered: Response | undefined;
    let measured: ReturnType<typeof beginMeter>;
    try {
      if (globalThis.__HERSPACE_DEV__ && this.preview) {
        if (!input.preview) throw new Error('A local connector response is required in preview');
        response = await input.preview();
      } else {
        const deadline = AbortSignal.timeout(input.timeoutMs ?? 30000);
        measured = beginMeter(this.db, provider, this.config.HERSPACE_LLM_PROVIDER, pathname);
        response = await this.fetchImpl(url, {
          method,
          headers,
          body,
          redirect: 'error',
          signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline,
        });
      }
      permitted();
      delivered = verify || authorized ? guarded(response, permitted) : response;
      return delivered;
    } catch {
      await response?.body?.cancel().catch(() => undefined);
      throw new GatewayError(provider, 0);
    } finally {
      const status = response?.status ?? 0;
      finish?.(status);
      measured?.(status, delivered);
      if (globalThis.__HERSPACE_DEV__ && this.preview)
        this.consent?.report(provider, !!response?.ok);
      const refused = status === 403 || status === 405;
      recordTrace(this.db, {
        id: randomUUID(),
        provider,
        method,
        gateway_path: tracePath(gatewayProvider, path),
        status_code: status,
        latency_ms: Math.round(performance.now() - started),
        outcome:
          globalThis.__HERSPACE_DEV__ && this.preview
            ? 'preview_mock'
            : globalThis.__HERSPACE_DEV__ && refused
              ? 'blocked_by_gateway'
              : response?.ok
                ? 'ok'
                : 'error',
        note:
          globalThis.__HERSPACE_DEV__ && this.preview
            ? refused
              ? 'Simulated refusal'
              : 'Local preview'
            : refused
              ? 'Request refused'
              : response?.ok
                ? ''
                : 'Connector error',
        created_at: new Date().toISOString(),
      });
    }
  }
}
