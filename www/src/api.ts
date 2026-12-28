import type { dashboard } from '../../src/agent/context';
import type { companionTurn } from '../../src/agent/orchestrator';
import type { auditSpriteEnvironment } from '../../src/connectors/telemetry';
import type { Trace } from '../../src/storage/repositories';
export type { CareEvent } from '../../src/domain/events';
export type { Activity } from '../../src/domain/relief-catalog';
export type { Safety } from '../../src/domain/safety';
export type { Profile, DailyLog, Reminder, ReliefSession } from '../../src/storage/repositories';
export type State = ReturnType<typeof dashboard> & { mode: 'preview' | 'live'; demo: boolean };
export type Turn = Awaited<ReturnType<typeof companionTurn>>;
export type Inspection = ReturnType<typeof auditSpriteEnvironment> & {
  counts: Record<string, number>;
  dbBytes: number;
  connector_traces: Trace[];
};
export type Tab = 'Today' | 'Friend' | 'Care' | 'Vault';
export async function api<T>(
  url: string,
  body?: object,
  method = body ? 'POST' : 'GET',
): Promise<T> {
  const form = body instanceof FormData;
  const res = await fetch('/api/' + url, {
    method,
    headers: body && !form ? { 'Content-Type': 'application/json' } : undefined,
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const error: unknown = await res.json().catch(() => null);
    throw new Error(
      error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
        ? error.error
        : 'Please try again.',
    );
  }
  return res.json();
}
export function errorMessage(error: unknown) {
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
