import { deviceActivity } from './inbox.js';
import { z } from 'zod';

const marker = z.union([z.uuid(), z.string().regex(/^[a-f0-9]{64}$/)]);
export const deliveryQuery = z.strictObject({
  device: z.uuid(),
  activity: deviceActivity.optional(),
  since: z.int().positive(),
  after: marker.optional(),
  confirm: marker.optional(),
});
export const deliveryItem = z.strictObject({
  marker,
  revision: z.int().positive(),
  due: z.int().positive(),
  expires: z.int().positive(),
  local: z.boolean(),
});
export type DeliveryItem = z.infer<typeof deliveryItem>;
export const deliveryPage = z.strictObject({
  items: z.array(deliveryItem).max(32),
  next: z.int().positive().nullable(),
  after: marker.optional(),
});

export type DeliveryPage = z.infer<typeof deliveryPage>;
