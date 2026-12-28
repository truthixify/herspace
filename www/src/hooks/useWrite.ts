import { z } from 'zod';
import { appointment } from '../../../src/domain/visits';
import { receiptSchema, confirmedCare, confirmedLog, confirmedPeriod } from '../logReceipt';
import { delivery } from '../native/phoneEffects';
import { phone } from '../native/runtime';
import { createContext, useContext } from 'react';
import { useApi, ApiFailure, type State } from '../api';
import type { Capture } from '../../../src/server/receipts';

const visitReceipt = z.object({ receipt: receiptSchema, appointment });
function confirmedVisit(value: unknown, capture: Capture, path: string, revision?: number) {
  const parsed = visitReceipt.safeParse(value);
  if (!parsed.success) return false;
  const { appointment: a, receipt } = parsed.data;
  return (
    receipt.clientEventId === capture.clientEventId &&
    receipt.entryId === a.id &&
    receipt.revision === a.revision &&
    a.revision === (revision ?? 0) + 1 &&
    (revision === undefined ? path === 'appointments' : path === 'appointments/' + a.id)
  );
}
function confirmedUpdate(value: unknown, capture: Capture, path: string, payload: object) {
  const receipt = z.object({ receipt: receiptSchema }).safeParse(value);
  if (!receipt.success || receipt.data.receipt.clientEventId !== capture.clientEventId)
    return false;
  const result = receipt.data.receipt;
  if (path === 'inbox/preferences') {
    const source = z
      .object({ category: z.string(), revision: z.int(), enabled: z.boolean() })
      .safeParse(payload);
    return (
      source.success &&
      result.entryId === 'preferences:' + source.data.category &&
      result.revision === source.data.revision + 1
    );
  }
  const request = z.object({ revision: z.int(), action: z.string() }).safeParse(payload);
  const answer = z
    .object({ revision: z.int(), action: z.string(), actedAt: z.iso.datetime() })
    .safeParse(value);
  return (
    request.success &&
    answer.success &&
    result.entryId === path.split('/')[1] &&
    result.revision === request.data.revision &&
    result.revision === answer.data.revision &&
    request.data.action === answer.data.action
  );
}
export const Writes = createContext<Map<string, Capture> | null>(null);

export function useWrite(
  data: Pick<State, 'episodeId'> & { profile: Pick<State['profile'], 'id'> },
) {
  const api = useApi();
  const outstanding = useContext(Writes);
  return async function write<T>(path: string, payload: object, revision?: number): Promise<T> {
    if (!outstanding) throw new Error('Reopen your space before saving.');
    const key = JSON.stringify([data.profile.id, data.episodeId, path, payload, revision]);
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
      const result = await api<T>(
        path,
        { ...payload, ...capture },
        path === 'inbox/preferences' ? 'PUT' : revision === undefined ? 'POST' : 'PATCH',
        {
          ...(revision === undefined ? {} : { 'If-Match': '"' + revision + '"' }),
          'Idempotency-Key': capture.clientEventId,
        },
      );
      if (
        (path.startsWith('inbox/') && !confirmedUpdate(result, capture, path, payload)) ||
        (path.startsWith('appointments') && !confirmedVisit(result, capture, path, revision)) ||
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
          ((path === 'relief/sessions' ||
            path.startsWith('appointments') ||
            path.startsWith('inbox/')) &&
            [409, 412].includes(error.status)))
      )
        outstanding.delete(key);
      throw error;
    }
  };
}
