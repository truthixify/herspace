import { useEffect, useRef } from 'react';

export const sessionTimeout = 16000;

export function useReconnect(enabled: boolean, retry: () => Promise<void>) {
  const pending = useRef(false);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let attempt = 0;
    let timer: number | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!active || document.hidden || !navigator.onLine) return;
      timer = window.setTimeout(run, [2000, 6000, 15000, 30000][attempt] ?? 60000);
    };
    async function run() {
      if (!active || document.hidden || !navigator.onLine || pending.current) return;
      clearTimeout(timer);
      pending.current = true;
      attempt++;
      try {
        await retry();
      } finally {
        pending.current = false;
        schedule();
      }
    }
    function resume() {
      if (!document.hidden) void run();
      else clearTimeout(timer);
    }
    schedule();
    window.addEventListener('online', resume);
    window.addEventListener('herspace-resume', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('online', resume);
      window.removeEventListener('herspace-resume', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, retry]);
}
