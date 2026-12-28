import { confirmedCare, confirmedLog, confirmedPeriod } from '../logReceipt';
import { delivery } from '../native/phoneEffects';
import { phone } from '../native/runtime';
import { createContext, useContext } from 'react';
import { useApi, ApiFailure, type State } from '../api';
import type { Capture } from '../../../src/server/receipts';

export const Writes = createContext<Map<string, Capture> | null>(null);

export function useWrite(data: State) {
  const api = useApi();
  const outstanding = useContext(Writes);
  return async function write<T>(path: string, payload: object): Promise<T> {
    if (!outstanding) throw new Error('Reopen your space before saving.');
    const key = JSON.stringify([data.profile.id, data.episodeId, path, payload]);
    const capture = outstanding.get(key) ?? {
      clientEventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      origin: phone.platform,
      ...((path === 'logs' || path === 'relief/sessions') && data.episodeId
        ? { episodeId: data.episodeId }
        : {}),
    };
    outstanding.set(key, capture);
    try {
      const result = await api<T>(path, { ...payload, ...capture }, 'POST', {
        'Idempotency-Key': capture.clientEventId,
      });
      if (
        (path === 'relief/sessions' && !confirmedCare(result, capture, payload)) ||
        (path === 'periods' && !confirmedPeriod(result, capture, payload)) ||
        (path === 'logs' && !confirmedLog(result, capture, payload))
      )
        throw new Error('We couldn’t verify the receipt. Retry the same save to check it.');
      outstanding.delete(key);
      if (path !== 'relief/sessions') delivery.cue('save');
      return result;
    } catch (error) {
      if (
        error instanceof ApiFailure &&
        ([400, 403, 413, 415, 422].includes(error.status) ||
          (path === 'relief/sessions' && [409, 412].includes(error.status)))
      )
        outstanding.delete(key);
      throw error;
    }
  };
}
