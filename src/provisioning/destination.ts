import { createHash } from 'node:crypto';
import { readKey } from '../personal/delegation.js';
import { z } from 'zod';
export const organization = z.string().regex(/^[a-z0-9-]+$/);
export const pinnedImage = z.string().regex(/^[a-z0-9.-]+\/[a-z0-9._\/-]+@sha256:[0-9a-f]{64}$/);
export function serviceOrigin(address: string) {
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.sprites\.app\/?$/.test(address))
    return null;
  const url = new URL(address);
  return url.href === url.origin + '/' ? url.origin : null;
}
export function authorityId(access: string, scheduler: string) {
  if (access === scheduler) throw new Error('Use separate owner and scheduler authorities.');
  readKey(access);
  readKey(scheduler);
  return createHash('sha256')
    .update(access + '.' + scheduler)
    .digest('hex');
}
