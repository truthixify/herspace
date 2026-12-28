import { sign, type KeyObject } from 'node:crypto';
import type { Target, Channel } from './target.js';

export type Outcome = 'accepted' | 'lost' | 'failed' | 'unknown' | 'retry';
export type Result = { outcome: Outcome; retryAt?: number };
export type Notice = { reference: string; expires: number };
export type Send = (notice: Notice, permit: () => void) => Promise<Result>;
export type Provider = {
  channel: Channel;
  applicationKey?: string;
  prepare: (address: Target, signal: AbortSignal) => Promise<Send>;
  close?: () => void;
};
export const copy = { title: 'HerSpace', body: 'You have an update in HerSpace.' };
export function ttl(notice: Notice) {
  const seconds = Math.floor((notice.expires - Date.now()) / 1000);
  if (seconds <= 0) throw new Error('Update expired.');
  return Math.min(seconds, 86400);
}
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
export function signed(key: KeyObject, fields: object, claims: object) {
  const value = encode(fields) + '.' + encode(claims);
  const signature = sign('sha256', Buffer.from(value), { key, dsaEncoding: 'ieee-p1363' });
  return value + '.' + signature.toString('base64url');
}
export function retry(header?: string | null): Result {
  const at =
    header && /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header ?? '');
  return { outcome: 'retry', retryAt: Number.isSafeInteger(at) ? at : undefined };
}
