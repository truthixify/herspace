import { useEffect } from 'react';
import type { CareEvent } from '../api';

export function useRealtimeEvents(profileId: string | undefined, refresh: () => Promise<void>) {
  useEffect(() => {
    if (!profileId) return;
    const stream = new EventSource('/api/events');
    stream.addEventListener('reminder_due', (event) => {
      const data: CareEvent = JSON.parse(event.data);
      if (data.profileId === profileId) void refresh();
    });
    return () => stream.close();
  }, [profileId, refresh]);
}
