import { LoadingText } from '../components/LoadingText';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import * as z from 'zod/mini';

const publicStatus = z.strictObject({
  signIn: z.boolean(),
  enrollment: z.enum(['open', 'invited', 'closed', 'full']),
  terms: z.nullable(
    z.strictObject({
      from: z.iso.datetime(),
      until: z.iso.datetime(),
      support: z.email().check(z.maxLength(254)),
      revision: z.string().check(z.regex(/^[\w.-]{1,40}$/)),
      userCostCents: z.literal(0),
    }),
  ),
});
type Availability = z.infer<typeof publicStatus>;
const Status = createContext<Availability | null | undefined>(undefined);
export function useAvailability() {
  return useContext(Status);
}
export function AvailabilityProvider({ children }: { children: ReactNode }) {
  const [value, set] = useState<Availability | null>();
  useEffect(() => {
    if (__HERSPACE_DEV__) return;
    let request: AbortController | undefined;
    let timer: number;
    async function read() {
      clearTimeout(timer);
      request?.abort();
      const current = new AbortController();
      request = current;
      const timeout = window.setTimeout(() => current.abort(), 8000);
      try {
        const response = await fetch('/availability.json', {
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          signal: current.signal,
        });
        if (!response.ok) throw new Error();
        const status = publicStatus.parse(await response.json());
        if (current.signal.aborted) return;
        const terms = status.terms;
        const now = Date.now();
        if (terms && Date.parse(terms.from) >= Date.parse(terms.until)) throw new Error();
        if (
          status.enrollment !== 'closed' &&
          (!status.signIn ||
            !terms ||
            now < Date.parse(terms.from) ||
            now >= Date.parse(terms.until))
        )
          status.enrollment = 'closed';
        set(status);
        const boundary = terms
          ? [Date.parse(terms.from), Date.parse(terms.until)].find((t) => t > now)
          : undefined;
        if (boundary) timer = window.setTimeout(read, Math.min(2147483647, boundary - now));
      } catch {
        if (request === current) set(null);
      } finally {
        clearTimeout(timeout);
      }
    }
    const show = () => {
      if (!document.hidden) void read();
    };
    void read();
    document.addEventListener('visibilitychange', show);
    return () => {
      request?.abort();
      request = undefined;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
    };
  }, []);
  return <Status.Provider value={value}>{children}</Status.Provider>;
}
export function AvailabilityLabel() {
  const value = useAvailability();
  return (
    <span role="status">
      {value === undefined ? (
        <LoadingText>Checking availability</LoadingText>
      ) : !value ? (
        'Open the app to check availability'
      ) : value.enrollment === 'invited' ? (
        'New accounts by invitation'
      ) : value.enrollment === 'open' ? (
        'New accounts available'
      ) : value.enrollment === 'full' ? (
        'All places are taken for new accounts'
      ) : value.signIn ? (
        'Existing accounts can sign in'
      ) : (
        'New accounts are closed'
      )}
    </span>
  );
}
export function AccessTerms() {
  const status = useAvailability();
  const terms = status?.terms;
  const moment = (value: string) =>
    new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section className="site-line" id="access">
      <h2>Access and terms</h2>
      <div>
        <p>
          <AvailabilityLabel />
        </p>
        {terms && (
          <p>
            HerSpace covers the cost. The service is free for you from {moment(terms.from)} until{' '}
            {moment(terms.until)}. Confirm availability before creating a space.
          </p>
        )}
        <p>
          WorkOS verifies your account. You can choose which optional services receive information.
          To leave, open Account &amp; privacy to export your history or close your account.
        </p>
        <a className="site-link" href="/app">
          Open web app
        </a>
      </div>
    </section>
  );
}
export function SupportContact() {
  const status = useAvailability();
  if (!status?.terms) return <p>Check the sign-in page for current support details.</p>;
  const { support, revision } = status.terms;
  return (
    <p>
      Contact{' '}
      <a className="site-link support-address" href={'mailto:' + support}>
        {support}
      </a>
      . If you have no error reference, use {revision}.
    </p>
  );
}
