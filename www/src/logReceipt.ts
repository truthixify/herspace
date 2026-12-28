import { z } from 'zod';
import { localTime } from '../../src/domain/dates.js';
import { guidanceKeys } from '../../src/domain/safety-rules.js';
import type { Capture } from '../../src/server/receipts.js';
const level = z.enum(['normal', 'caution', 'urgent']);
const ack = z.object({
  receipt: z.object({
    clientEventId: z.string(),
    entryId: z.string().min(1),
    receivedAt: z.iso.datetime(),
    revision: z.int().positive(),
    replayed: z.boolean(),
  }),
  log: z.object({ id: z.string().min(1), created_at: z.iso.datetime(), log_date: z.iso.date() }),
  safetyLevel: level,
  memoryStatus: z.enum([
    'off',
    'pending',
    'sending',
    'retry',
    'uncertain',
    'complete',
    'failed',
    'cancelled',
  ]),
  safety: z.object({
    level,
    rulesVersion: z.string(),
    reasons: z.array(z.string()),
    guidance: z.enum(guidanceKeys).optional(),
    actionAdvice: z.array(z.string()),
    addToVisitBrief: z.boolean(),
    bannerTitle: z.string().optional(),
    bannerBody: z.string().optional(),
  }),
});

export type SavedLog = z.infer<typeof ack>;
export function confirmedLog(result: unknown, capture: Capture, payload: object) {
  const checked = ack.safeParse(result);
  if (!checked.success) return;
  const { log, receipt, safety, safetyLevel } = checked.data;
  const date =
    'log_date' in payload && payload.log_date
      ? payload.log_date
      : localTime(new Date(capture.occurredAt), capture.timeZone).date;
  if (
    receipt.clientEventId === capture.clientEventId &&
    receipt.entryId === log.id &&
    safetyLevel === safety.level &&
    log.created_at === capture.occurredAt &&
    date === log.log_date
  )
    return checked.data;
}
export function processing(status: SavedLog['memoryStatus']) {
  switch (status) {
    case 'pending':
    case 'sending':
      return 'Your optional memory update is in progress.';
    case 'retry':
      return 'Your optional memory update will be tried again.';
    case 'uncertain':
      return 'We couldn’t confirm the memory update yet.';
    case 'failed':
      return 'The memory update failed. Your entry is safe in History.';
    case 'cancelled':
      return 'The memory update was cancelled.';
    default:
      return '';
  }
}
