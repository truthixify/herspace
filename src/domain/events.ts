import type { ServerResponse } from 'node:http';
import type { Reminder } from '../storage/repositories.js';
import type { Safety } from './safety.js';

export type TrackingChange = 'all' | 'estimates' | 'care' | 'dates';
export type CareEvent = { profileId: string } & (
  | { type: 'reminder_due'; reminder: Reminder }
  | { type: 'consents_changed' }
  | { type: 'tracking_changed'; withdraw?: TrackingChange }
  | { type: 'schedule_changed'; revision: number }
  | { type: 'history_changed'; datesChanged?: true }
  | { type: 'log_saved'; id: string }
  | { type: 'vault_synced'; count: number }
  | { type: 'brief_ready'; id: string }
  | { type: 'safety_read' }
  | { type: 'safety_alert'; safety: Safety }
  | { type: 'conversation_saved'; id: string }
);

export class EventBus {
  private listeners = new Set<(event: CareEvent) => void>();
  subscribe(profileId: string, listener: (event: CareEvent) => void) {
    const scoped = (event: CareEvent) => {
      if (event.profileId === profileId) listener(event);
    };
    this.listeners.add(scoped);
    return () => this.listeners.delete(scoped);
  }
  emit(event: CareEvent) {
    for (const deliver of this.listeners) deliver(event);
  }
  get size() {
    return this.listeners.size;
  }
}

export function streamEvents(
  bus: EventBus,
  profileId: string,
  response: ServerResponse,
  authorize?: () => void,
  scheduleChanges = true,
  trackingRevision?: number,
  calendarStamp?: string,
) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.write(
    trackingRevision === undefined
      ? ': connected\n\n'
      : `: connected ${trackingRevision}${calendarStamp ? ' ' + calendarStamp : ''}\n\n`,
  );
  const write = (message: string) => {
    try {
      authorize?.();
    } catch {
      response.end();
      return;
    }
    if (!response.destroyed && !response.writableEnded && !response.write(message)) response.end();
  };
  const unsubscribe = bus.subscribe(profileId, (event) => {
    if (event.type === 'schedule_changed' && !scheduleChanges) return;
    write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const heartbeat = setInterval(() => write(': heartbeat\n\n'), 15000);
  heartbeat.unref();
  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  response.once('close', cleanup);
  response.once('error', cleanup);
}
