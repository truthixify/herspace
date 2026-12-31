import { z } from 'zod';

export const applicationPin = z
  .string()
  .regex(/^[0-9a-f-]{36}@sha256:[0-9a-f]{64}$/)
  .refine((value) => z.uuid().safeParse(value.slice(0, 36)).success);

export function applicationDigest(pin: string | undefined, environment: string) {
  return pin?.startsWith(environment + '@sha256:') ? pin.slice(-64) : undefined;
}

export function ownerProgram(pin: string | undefined, environment: string) {
  const digest = applicationDigest(pin, environment);
  return digest ? '/opt/herspace/owner-' + digest + '.js' : '/opt/herspace/owner.js';
}
