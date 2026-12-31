import {
  checkAnswers,
  declinedAnswers,
  cravings,
  observationText,
} from '../../../src/domain/check-in.js';
import { confirmedLog, type SavedLog } from '../logReceipt.js';
import { z } from 'zod';
import {
  evaluateClinicalSafety,
  higherSafety,
  type Safety,
} from '../../../src/domain/safety-rules.js';

import { pregnancyContext } from '../../../src/domain/tracking.js';
import { effectiveWindow, permission, type Pair, type WindowRecord } from './offline.js';
const level = z.enum(['normal', 'caution', 'urgent']);
const checkIn = z.strictObject({
  log_date: z.iso.date().optional(),
  pain_level: z.int().min(0).max(10).nullable(),
  declined: declinedAnswers.optional(),
  cravings: cravings.optional(),
  mood: z
    .string()
    .refine((m) => ['calm', 'happy', 'sensitive', 'anxious', 'low', 'exhausted'].includes(m))
    .nullable(),
  symptoms: z.array(z.string().min(1).max(64)).max(32),
  energy_level: z.int().min(1).max(5).nullable(),
  sleep_hours: z.number().min(0).max(24).nullable(),
  hydration_glasses: z.int().nonnegative().nullable(),
  currentOrRecentPregnancy: z.boolean(),
  pregnancy_context: pregnancyContext.nullable().optional(),
  free_text: z.string().max(4000),
  minimumLevel: level,
});
const log = z.union([checkIn, z.strictObject({ fetal_kicks: z.literal(1) })]);
const record = z.strictObject({
  clientEventId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  occurredAt: z.iso.datetime(),
  timeZone: z
    .string()
    .min(1)
    .max(128)
    .refine((zone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return !/^[-+]/.test(zone);
      } catch {
        return false;
      }
    }),
  episodeId: z.string().min(1).max(128).nullable(),
  origin: z.enum(['ios', 'android']),
  payload: log,
});
const item = record
  .extend({ review: z.boolean(), resolution: z.literal('original').optional() })
  .refine((row) => !row.resolution || (!!row.episodeId && 'fetal_kicks' in row.payload));
const address = { scope: z.uuid(), endpoint: z.string().min(1) };
const notificationId = z.int().positive().max(0x7fffffff);
const registration = z.strictObject({ id: notificationId, marker: z.uuid() });
const periodAlerts = z.strictObject({
  deviceId: z.uuid(),
  ids: z.array(notificationId).max(128),
  registrations: z.array(registration).max(512).optional(),
});
const previous = z.strictObject({ version: z.literal(1), ...address, items: z.array(record) });
const current = z.strictObject({
  version: z.literal(2),
  ...address,
  items: z.array(item),
  alert: z.boolean(),
  offline: permission.optional(),
  periodAlerts: periodAlerts.optional(),
  read: z.string().max(128).optional(),
});
type Book = z.infer<typeof current>;
export type Draft = z.infer<typeof item>;
export type LogInput = z.infer<typeof log>;
export type Target = Pick<Book, 'scope' | 'endpoint'>;
export type Storage = {
  drafts(): Promise<{ value?: string }>;
  saveDrafts(input: { value?: string }): Promise<void>;
};
type Sync = {
  verify(signal: AbortSignal): Promise<Target>;
  send(body: Omit<Draft, 'payload' | 'review'> & LogInput, signal: AbortSignal): Promise<unknown>;
  accepted(safety: Safety): void;
};
export type Status =
  'ready' | 'syncing' | 'offline' | 'stalled' | 'review' | 'storage' | 'unverified';
const wrongSpace =
  'These drafts belong to another space. Reconnect the original account and service.';
const storageError = 'Protected storage is unavailable. Check free space and try again.';
class ProtectedWriteFailure extends Error {}
const empty = (owner: Target): Book => ({
  version: 2,
  items: [],
  scope: owner.scope,
  endpoint: owner.endpoint,
  alert: false,
});
export function localSafety(draft: Draft): Safety {
  const info = draft.payload;
  return evaluateClinicalSafety({
    mode: draft.episodeId ? 'pregnancy' : 'cycle',
    ...('symptoms' in info
      ? {
          text: observationText(info),
          symptoms: info.symptoms,
          minimumLevel: info.minimumLevel,
          painLevel: info.pain_level,
          currentOrRecentPregnancy: info.currentOrRecentPregnancy,
          pregnancyContext: info.pregnancy_context,
        }
      : {}),
  });
}
function decode(text: string) {
  try {
    const result = z.union([current, previous]).parse(JSON.parse(text));
    if (new Set(result.items.map((i) => i.clientEventId)).size !== result.items.length)
      throw new Error();
    return result;
  } catch {
    throw new Error(
      'This app cannot open your protected entries. They have been kept on this phone.',
    );
  }
}
function matches(saved: Target, expected: Target) {
  return saved.scope === expected.scope && saved.endpoint === expected.endpoint;
}

function restrictWindow(book: Book, pair: Pair) {
  const entry = book.offline;
  if (
    !entry ||
    pair.limit === undefined ||
    !matches(book, pair) ||
    entry.deviceId !== pair.deviceId ||
    entry.platform !== pair.platform
  )
    return book;
  const offline = effectiveWindow(book, pair);
  return offline === entry ? book : { ...book, offline };
}

export class DraftFile {
  private writes: Promise<void> = Promise.resolve();
  private version = 0;
  private current?: DraftQueue;
  constructor(private store: Storage) {}
  private async persist(next: Book) {
    try {
      await this.store.saveDrafts(
        next.items.length || next.alert || next.read || next.offline || next.periodAlerts
          ? { value: JSON.stringify(next) }
          : {},
      );
    } catch {
      throw new ProtectedWriteFailure(storageError);
    }
  }
  async restrict(pair: Pair) {
    if (pair.limit === undefined) return true;
    try {
      const writer = await this.serial(async () => {
        if (this.current?.isOpen) return this.current;
        const { value } = await this.store.drafts();
        if (value === undefined) return;
        const book = decode(value);
        if (book.version !== 2) return;
        const next = restrictWindow(book, pair);
        if (next !== book) await this.persist(next);
      });
      await writer?.restrict(pair);
      return true;
    } catch (error) {
      if (error instanceof ProtectedWriteFailure) return false;
      throw error;
    }
  }
  private serial<T>(operation: () => Promise<T>) {
    const next = this.writes.then(operation);
    this.writes = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async binding() {
    return this.serial(async () => {
      const { value } = await this.store.drafts();
      if (value === undefined) return;
      const { scope, endpoint, items } = decode(value);
      return { scope, endpoint, pending: items.length };
    });
  }
  seal() {
    this.current?.close();
    this.current = undefined;
    this.version++;
    return this.writes;
  }
  clear(target?: Target) {
    void this.seal();
    return this.serial(async () => {
      if (target) {
        const { value } = await this.store.drafts();
        if (value !== undefined && !matches(decode(value), target)) throw new Error(wrongSpace);
      }
      await this.store.saveDrafts({});
    });
  }
  open(target: Target, platform?: Draft['origin']) {
    void this.seal();
    const version = this.version;
    const check = () => {
      if (version !== this.version) throw new Error('This protected session ended.');
    };
    return this.serial(async () => {
      check();
      const { value } = await this.store.drafts();
      check();
      const old = value === undefined ? empty(target) : decode(value);
      if (!matches(old, target) || (platform && old.items.some((i) => i.origin !== platform)))
        throw new Error(wrongSpace);
      let book: Book;
      if (old.version === 1) {
        const items = old.items.map((row) => ({ ...row, review: false }));
        book = {
          ...empty(target),
          items,
          alert: items.some((row) => localSafety(row).level === 'urgent'),
        };
        await this.store.saveDrafts({ value: JSON.stringify(book) });
        check();
      } else book = old;
      const queue = new DraftQueue(
        book,
        check,
        (next) =>
          this.serial(async () => {
            check();
            await this.persist(next);
            check();
          }),
        platform,
      );
      this.current = queue;
      return queue;
    });
  }
}

export class DraftQueue {
  private work: Promise<void> = Promise.resolve();
  private running?: Promise<void>;
  private interruptions = 0;
  private abort = new AbortController();
  private listeners = new Set<() => void>();
  private confirmations = new Set<(receipt: SavedLog) => void>();
  private snapshot: { book: Book; status: Status };
  private closed = false;
  constructor(
    private book: Book,
    private check: () => void,
    private save: (book: Book) => Promise<void>,
    private platform?: Draft['origin'],
  ) {
    this.snapshot = { book, status: book.items[0]?.review ? 'review' : 'ready' };
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  onConfirmed(fn: (receipt: SavedLog) => void) {
    this.confirmations.add(fn);
    return () => {
      this.confirmations.delete(fn);
    };
  }
  read = () => this.snapshot;
  get isOpen() {
    return !this.closed;
  }
  restrict(pair: Pair) {
    return this.update((book) => restrictWindow(book, pair), undefined, true);
  }
  private show(status: Status) {
    if (this.closed) return;
    this.snapshot = { book: this.book, status };
    for (const listener of this.listeners) listener();
  }
  private guard() {
    this.check();
    if (this.closed) throw new Error('This protected session ended.');
  }
  private update(
    change: (book: Book) => Book,
    authorize?: (book: Book) => Promise<void>,
    metadata = false,
  ) {
    const operation = this.work.then(async () => {
      this.guard();
      const next = change(this.book);
      if (authorize) await authorize(this.book);
      if (next === this.book) return;
      this.guard();
      try {
        await this.save(next);
      } catch (error) {
        this.show('storage');
        throw error;
      }
      this.guard();
      this.book = next;
      this.show(
        next.items[0]?.review
          ? 'review'
          : metadata
            ? this.snapshot.status
            : this.snapshot.status === 'syncing'
              ? 'syncing'
              : 'ready',
      );
    });
    this.work = operation.catch(() => {});
    return operation;
  }
  periodAlerts(deviceId: string) {
    return {
      read: () => {
        this.guard();
        const saved = this.book.periodAlerts;
        return saved?.deviceId === deviceId ? [...saved.ids] : [];
      },
      registrations: () => {
        this.guard();
        const saved = this.book.periodAlerts;
        return saved?.deviceId === deviceId ? [...(saved.registrations ?? [])] : [];
      },
      save: (ids: number[], registrations: z.infer<typeof registration>[] = []) =>
        this.update(
          (book) => {
            const next =
              ids.length || registrations.length
                ? periodAlerts.parse({
                    deviceId,
                    ids,
                    registrations: registrations.length ? registrations : undefined,
                  })
                : undefined;
            return JSON.stringify(book.periodAlerts) === JSON.stringify(next)
              ? book
              : { ...book, periodAlerts: next };
          },
          undefined,
          true,
        ),
    };
  }
  configure(offline?: WindowRecord) {
    return this.update(
      (book) => {
        if (offline && this.platform && offline.platform !== this.platform)
          throw new Error(wrongSpace);
        return JSON.stringify(book.offline) === JSON.stringify(offline)
          ? book
          : { ...book, offline };
      },
      undefined,
      true,
    );
  }
  notice(alert: boolean, read?: string) {
    return this.update(
      (book) => (book.alert === alert && book.read === read ? book : { ...book, alert, read }),
      undefined,
      true,
    );
  }
  append(capture: z.input<typeof record>, authorize?: (book: Book) => Promise<void>) {
    const parsed = record.safeParse(capture);
    if (!parsed.success) throw new Error('Review the date and check-in values before saving.');
    if (this.platform && parsed.data.origin !== this.platform) throw new Error(wrongSpace);
    if (!parsed.data.episodeId && 'fetal_kicks' in parsed.data.payload)
      throw new Error('Movements need their original pregnancy timeline.');
    const invalid = checkAnswers(parsed.data.payload);
    if (invalid) throw new Error(invalid);
    const draft = { ...parsed.data, review: false };
    return this.update((book) => {
      if (book.items.length >= 100)
        throw new Error('This phone has 100 unsynced entries. Sync or review them to make space.');
      if (book.items.some((i) => i.clientEventId === draft.clientEventId))
        throw new Error('This entry is already pending.');
      return {
        ...book,
        items: [...book.items, draft],
        alert: book.alert || localSafety(draft).level === 'urgent',
      };
    }, authorize);
  }
  keepOriginalMovement(eventId: string) {
    return this.update((book) => {
      const first = book.items[0];
      if (
        !first?.review ||
        !first.episodeId ||
        first.clientEventId !== eventId ||
        !('fetal_kicks' in first.payload)
      )
        throw new Error('Compare the pending movement with its original timeline first.');
      return {
        ...book,
        items: [{ ...first, review: false, resolution: 'original' }, ...book.items.slice(1)],
      };
    });
  }
  discard(eventId: string) {
    return this.update((book) => {
      if (!book.items.some((row) => row.clientEventId === eventId && row.review))
        throw new Error('Review this entry first.');
      return { ...book, items: book.items.filter((row) => row.clientEventId !== eventId) };
    });
  }
  close() {
    this.closed = true;
    this.abort.abort();
    this.listeners.clear();
    this.confirmations.clear();
  }
  sync(service: Sync) {
    this.running ??= this.drain(service).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  private async transfer<T>(work: (signal: AbortSignal) => Promise<T>) {
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    const timer = setTimeout(stop, 15000);
    this.abort.signal.addEventListener('abort', stop, { once: true });
    try {
      return await work(attempt.signal);
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener('abort', stop);
    }
  }
  private async drain(service: Sync) {
    await this.work;
    while (!this.closed && this.book.items.length) {
      const first = this.book.items[0]!;
      if (first.review) {
        this.show('review');
        return;
      }
      const { payload, review, ...capture } = first;
      this.show('syncing');
      let reply;
      try {
        this.guard();
        const target = await this.transfer((signal) => service.verify(signal));
        this.guard();
        if (!matches(this.book, target)) {
          this.show('unverified');
          return;
        }
        reply = confirmedLog(
          await this.transfer((signal) => service.send({ ...capture, ...payload }, signal)),
          capture,
          payload,
        );
        this.guard();
        if (!reply) {
          this.show('unverified');
          return;
        }
      } catch (error) {
        if (this.closed) return;
        const status =
          error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
        if ([400, 403, 409, 413, 422].includes(status)) {
          await this.update((book) => ({
            ...book,
            items: book.items.map((row) => (row === first ? { ...row, review: true } : row)),
          })).catch(() => {});
        } else if (status === 401) this.show('unverified');
        else this.show(++this.interruptions >= 4 ? 'stalled' : 'offline');
        return;
      }
      this.interruptions = 0;
      const safety = higherSafety(localSafety(first), reply.safety);
      service.accepted(safety);
      try {
        await this.update((book) => ({
          ...book,
          items: book.items.filter((row) => row !== first),
        }));
      } catch {
        return;
      }
      for (const receive of this.confirmations) receive(reply);
    }
    if (!this.closed && this.snapshot.status === 'syncing') this.show('ready');
  }
}
