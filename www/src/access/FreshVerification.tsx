import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useApi, errorMessage } from '../api';
import {
  beginIdentity,
  cancelIdentity,
  finishIdentity,
  pendingIdentity,
  type Verified,
} from './authorization';
import type { Purpose } from '../../../src/managed/attempts';

type State = {
  purpose: Purpose;
  operation: string;
  verified?: Verified;
  message?: string;
  pending?: boolean;
};
type Verify = {
  action?: State;
  start: (purpose: Purpose, operation: string) => Promise<void>;
  clear: () => void;
};
const Fresh = createContext<Verify | undefined>(undefined);
export const useVerification = () => useContext(Fresh);

export function FreshVerification({ children }: { children: ReactNode }) {
  return __HERSPACE_DEV__ ? <>{children}</> : <VerifiedAccount>{children}</VerifiedAccount>;
}
function VerifiedAccount({ children }: { children: ReactNode }) {
  const client = useApi();
  const [action, set] = useState<State>();
  const clear = useCallback(() => {
    set(undefined);
    if (action?.pending) void cancelIdentity(client).catch(() => {});
  }, [client, action?.pending]);
  const start = useCallback(
    async (purpose: Purpose, operation: string) => {
      set({ purpose, operation, pending: true });
      try {
        await beginIdentity(purpose, operation, client);
      } catch (error) {
        set({ purpose, operation, message: errorMessage(error) });
      }
    },
    [client],
  );
  useEffect(() => {
    let active = true;
    const receive = async () => {
      const p = await pendingIdentity();
      if (
        !active ||
        !p ||
        !['revoke', 'export', 'remove', 'closure', 'endpoint', 'retry'].includes(p.purpose)
      )
        return;
      const current = { purpose: p.purpose, operation: p.operation };
      try {
        const result = await finishIdentity(client);
        if (!active) return;
        if (result?.result === 'verified') set({ ...current, verified: result });
        else if (result)
          set({
            ...current,
            message:
              result.result === 'cancelled'
                ? 'Verification cancelled.'
                : 'Your account could not be verified.',
          });
        else set({ ...current, pending: true });
      } catch (error) {
        if (active) set({ ...current, message: errorMessage(error) });
      }
    };
    const check = () =>
      void receive().catch(() => {
        if (active) set(undefined);
      });
    check();
    window.addEventListener('herspace-signin', check);
    return () => {
      active = false;
      window.removeEventListener('herspace-signin', check);
    };
  }, [client]);
  useEffect(() => {
    if (!action?.verified) return;
    const timer = window.setTimeout(
      () =>
        set({
          purpose: action.purpose,
          operation: action.operation,
          message: 'Verification expired. Please verify again.',
        }),
      Math.max(0, action.verified.expires - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [action]);
  return <Fresh.Provider value={{ action, start, clear }}>{children}</Fresh.Provider>;
}
