import { z } from 'zod';

export const categories = z.enum([
  'period',
  'routine',
  'followup',
  'pregnancy',
  'visit',
  'care',
  'records',
  'access',
  'patterns',
]);
export type Category = z.infer<typeof categories>;
export const labels: Record<Category, string> = {
  period: 'Period preparation',
  routine: 'Water breaks and check-ins',
  followup: 'Follow-ups',
  pregnancy: 'Pregnancy updates',
  visit: 'Appointment preparation',
  care: 'Care timers',
  records: 'Reports, briefs and exports',
  access: 'Access and privacy',
  patterns: 'Pinned pattern reviews',
};
export const deviceActivity = z.strictObject({
  revision: z.int().positive(),
  at: z.int().positive(),
});
export type DeviceActivity = z.infer<typeof deviceActivity>;
export const inboxChoices = z.enum(['open', 'acknowledge', 'snooze', 'dismiss']);
export type InboxChoice = z.infer<typeof inboxChoices>;
export type Destination =
  | { kind: 'calendar' | 'checkin' | 'episode' | 'devices' | 'sharing' }
  | {
      kind:
        | 'log'
        | 'conversation'
        | 'visit'
        | 'care'
        | 'report'
        | 'brief'
        | 'export'
        | 'removal'
        | 'pattern';
      id: string;
      version?: number;
    };
export type InboxItem = {
  id: string;
  marker: string;
  revision: number;
  category: Category;
  title: string;
  actionLabel: string;
  dueAt: string;
  expiresAt: string;
  actions: InboxChoice[];
  openedAt: string | null;
};
export type InboxOptions = Record<Category, { enabled: boolean; revision: number }>;
export type InboxPage = {
  items: InboxItem[];
  preferences: InboxOptions;
  cursor: string;
  after: string | null;
  total: number;
  next: string | null;
};
