import { completeLogReceipt } from './logReceipt';
import { guidanceKeys, type Guidance } from '../../src/domain/safety-rules';
import { phone } from './native/runtime';
import { createContext, useContext } from 'react';
import type { ConsentLedger } from '../../src/domain/consent';
import type { setupFor } from '../../src/server/setup';
import type { ReminderSchedule } from '../../src/domain/reminder-plan';
import type { dashboard } from '../../src/agent/context';
import type { companionTurn } from '../../src/agent/orchestrator';
import type { auditSpriteEnvironment } from '../../src/connectors/telemetry';
import type { Trace } from '../../src/storage/repositories';
export type { CareEvent } from '../../src/domain/events';
export type { CareChoice as Activity } from '../../src/domain/relief-catalog';
export type { Safety } from '../../src/domain/safety';
export type { Profile, DailyLog, Reminder, ReliefSession } from '../../src/storage/repositories';
export type State = ReturnType<typeof dashboard> & {
  mode: 'preview' | 'live';
  demo: boolean;
  reminderSchedule: ReminderSchedule;
  calendarStamp?: string;
  consents: ReturnType<ConsentLedger['list']>;
  syncedAt: string;
  setup: ReturnType<typeof setupFor>;
};
export type Turn = Awaited<ReturnType<typeof companionTurn>>;
export type ServiceStatus = Pick<
  State['consents'][number],
  | 'purpose'
  | 'recipient'
  | 'availability'
  | 'permission'
  | 'enabled'
  | 'version'
  | 'recentRequest'
  | 'latestJob'
>;
export type Operation = NonNullable<ServiceStatus['latestJob']> & { affectedRecord: string | null };
type Environment = ReturnType<typeof auditSpriteEnvironment>;
export type Inspection = Omit<Environment, 'gatewayBaseUrl' | 'configuredConnectors'> & {
  configuredConnectors: Pick<Environment['configuredConnectors'][number], 'provider' | 'mode'>[];
  observedAt: string;
  services: ServiceStatus[];
  counts: Record<string, number>;
  dbBytes: number;
  connector_traces: Trace[];
};
export type Tab = 'Today' | 'Friend' | 'Care' | 'Vault';
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reference?: string,
    readonly urgentAction?: Guidance,
  ) {
    super(message);
  }
}
export type PairedDevice = {
  deviceId: string;
  scope: string;
  expiresAt: string;
  renewUntil?: string;
  serviceUntil?: string;
};
export function clientFor(owner?: PairedDevice, onLoss?: () => void) {
  const lifetime = new AbortController();
  let supportReference: string | undefined;
  async function raw(
    url: string,
    body?: object,
    method = body ? 'POST' : 'GET',
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ) {
    if (lifetime.signal.aborted) throw new ApiFailure(401, 'This device session ended.');
    const form = body instanceof FormData;
    const res = await phone
      .send(
        url,
        {
          method,
          cache: 'no-store',
          signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
          headers: {
            ...headers,
            'X-HerSpace-Request': '1',
            ...(owner
              ? { 'X-HerSpace-Scope': owner.scope, 'X-HerSpace-Device': owner.deviceId }
              : {}),
            ...(body && !form ? { 'Content-Type': 'application/json' } : {}),
          },
          body: form ? body : body ? JSON.stringify(body) : undefined,
        },
        owner,
      )
      .catch((reason: unknown) => {
        if (owner && phone.installed && !phone.paired && !lifetime.signal.aborted) onLoss?.();
        throw reason;
      });
    if (
      owner &&
      phone.installed &&
      url === 'session' &&
      !phone.paired &&
      !lifetime.signal.aborted
    ) {
      onLoss?.();
      throw new ApiFailure(401, 'This phone is no longer connected.');
    }
    if (!res.ok) {
      const error: unknown = await res.json().catch(() => null);
      if (
        owner &&
        res.status === 401 &&
        !headers['X-HerSpace-Verification'] &&
        !lifetime.signal.aborted
      )
        onLoss?.();
      if (
        error &&
        typeof error === 'object' &&
        'reference' in error &&
        typeof error.reference === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(error.reference)
      )
        supportReference = error.reference;
      throw new ApiFailure(
        res.status,
        error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
          ? error.error
          : 'Please try again.',
        error &&
          typeof error === 'object' &&
          'reference' in error &&
          typeof error.reference === 'string'
          ? error.reference
          : undefined,
        error && typeof error === 'object' && 'urgentAction' in error
          ? guidanceKeys.find((item) => item === error.urgentAction)
          : undefined,
      );
    }
    if (lifetime.signal.aborted) throw new ApiFailure(401, 'This device session ended.');
    return res;
  }
  async function json<T>(...args: Parameters<typeof raw>): Promise<T> {
    const response = await raw(...args);
    const result: T = await response.json();
    const [path, body, method, , signal] = args;
    if (owner && path === 'logs' && body && (method === 'POST' || method === undefined))
      return completeLogReceipt(result, body, async (history) => {
        try {
          const record = await raw(history, undefined, 'GET', {}, signal);
          return await record.json();
        } catch (error) {
          if (error instanceof ApiFailure && error.status === 404) return undefined;
          throw error;
        }
      });
    return result;
  }
  return Object.assign(json, {
    raw,
    owner,
    reference: () => supportReference,
    close: () => lifetime.abort(),
  });
}
export const api = clientFor();
export const Requests = createContext(api);
export function useApi() {
  return useContext(Requests);
}
export function interruptedRequest(error: unknown) {
  return (
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    (error instanceof DOMException && ['TimeoutError', 'NetworkError'].includes(error.name)) ||
    (error instanceof ApiFailure && [408, 429, 500, 502, 503, 504].includes(error.status))
  );
}
export function errorMessage(error: unknown) {
  if (error instanceof Error && ['AbortError', 'TimeoutError', 'NetworkError'].includes(error.name))
    return 'Unable to reach HerSpace. Check your connection and try again.';
  return error instanceof Error && !(error instanceof TypeError)
    ? error.message
    : 'Unable to reach HerSpace. Check your connection and try again.';
}
export function shortDate(value: string, year = false) {
  return new Date(value.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: year ? 'numeric' : undefined,
    timeZone: 'UTC',
  });
}
