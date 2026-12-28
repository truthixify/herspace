import type { DraftQueue } from './queue.js';

export function requiresAttention(pending?: ReturnType<DraftQueue['read']>) {
  if (!pending) return false;
  const { status, book } = pending;
  return (
    status === 'storage' ||
    book.items.length === 100 ||
    (book.items.length > 0 &&
      (status === 'review' ||
        status === 'stalled' ||
        status === 'unverified' ||
        book.items.some((item) => item.review)))
  );
}
