import { LoadingText } from '../components/LoadingText';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useRef,
  type ReactNode,
} from 'react';
import { useApi, errorMessage } from '../api';
import {
  beginIdentity,
  cancelIdentity,
  finishIdentity,
  pendingIdentity,
  type Verified,
} from './authorization';
import { choiceBytes, type Choice } from '../../../src/managed/choice';
import type { Purpose } from '../../../src/managed/attempts';

type State = {
  purpose: Purpose;
  operation: string;
  choice?: Choice;
  verified?: Verified;
  message?: string;
  pending?: boolean;
};
type Verify = {
  action?: State;
  start: (purpose: Purpose, operation: string, choice?: Choice) => Promise<void>;
  clear: () => void;
};
const Fresh = createContext<Verify | undefined>(undefined);
export const useVerification = () => useContext(Fresh);

export function useAction(purpose: Purpose, operation: string, choice?: Choice) {
  const verification = useVerification();
  const action = verification?.action;
  const current =
    action?.purpose === purpose &&
    action.operation === operation &&
    (choice && action.choice
      ? choiceBytes(operation, choice) === choiceBytes(operation, action.choice)
      : !choice && !action.choice)
      ? action
      : undefined;
  return {
    proof: current?.verified?.proof,
    pending: !!current?.pending,
    notice: current ? <VerificationNotice action={current} clear={verification!.clear} /> : null,
    clear: verification?.clear,
    verify: async () => {
      if (!verification) throw new Error('Reopen this action to verify your account.');
      await verification.start(purpose, operation, choice);
    },
  };
}

function VerificationNotice({ action, clear }: { action: State; clear: () => void }) {
  return (
    <>
      <p role="status" className="access-note">
        {action.message ??
          (action.pending ? (
            <LoadingText>Verifying your account</LoadingText>
          ) : (
            'Account verified. Review your choice before you continue.'
          ))}
      </p>
      {action.pending && (
        <button className="text-btn" type="button" onClick={clear}>
          Cancel verification
        </button>
      )}
    </>
  );
}

type VerificationProps = { children: ReactNode };
export function FreshVerification(props: VerificationProps) {
  return __HERSPACE_DEV__ ? <>{props.children}</> : <VerifiedAccount {...props} />;
}
function VerifiedAccount({ children }: VerificationProps) {
  const client = useApi();
  const [action, set] = useState<State>();
  const version = useRef(0);
  const clear = useCallback(() => {
    version.current++;
    set(undefined);
    if (action?.pending) void cancelIdentity(client).catch(() => {});
  }, [client, action?.pending]);
  const start = useCallback(
    async (purpose: Purpose, operation: string, choice?: Choice) => {
      const turn = ++version.current;
      const current = { purpose, operation, choice };
      set({ ...current, pending: true });
      try {
        await beginIdentity(purpose, { operation, client, selection: choice });
      } catch (error) {
        if (turn === version.current) set({ ...current, message: errorMessage(error) });
      }
    },
    [client],
  );
  useEffect(() => {
    let active = true;
    const receive = async () => {
      const turn = version.current;
      const p = await pendingIdentity();
      if (
        !active ||
        !p ||
        turn !== version.current ||
        p.owner?.scope !== client.owner?.scope ||
        p.owner?.deviceId !== client.owner?.deviceId ||
        !['revoke', 'export', 'remove', 'closure', 'endpoint', 'receipt', 'retry'].includes(
          p.purpose,
        )
      )
        return;
      const current = { purpose: p.purpose, operation: p.operation, choice: p.choice };
      if (p.expires <= Date.now()) {
        set({ ...current, message: 'Verification expired. Please verify again.' });
        return;
      }
      try {
        const result = await finishIdentity(client);
        if (!active || turn !== version.current) return;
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
        if (active && turn === version.current) set({ ...current, message: errorMessage(error) });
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
          choice: action.choice,
          message: 'Verification expired. Please verify again.',
        }),
      Math.max(0, action.verified.expires - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [action]);
  return <Fresh.Provider value={{ action, start, clear }}>{children}</Fresh.Provider>;
}
