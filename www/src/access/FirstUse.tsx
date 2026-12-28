import type { OwnerSession } from '../../../src/managed/capabilities';
import { periodSafety } from '../../../src/domain/period';
import { Urgent } from '../components/Urgent';
import { validateSpace } from './session';
import { phone } from '../native/runtime';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowRight } from 'lucide-react';
import { useApi, ApiFailure, errorMessage, type State } from '../api';

export function FirstUse({
  done,
  signOut,
  capabilities,
}: {
  capabilities?: OwnerSession['capabilities'];
  done: (next: State) => void;
  signOut: () => Promise<void>;
}) {
  const api = useApi();
  const [busy, start] = useState(false);
  const [error, report] = useState('');
  const [goal, choose] = useState('');
  const [declineSharing, setDeclineSharing] = useState(false);
  const [flowWarning, warn] = useState<string>();
  const [period, changePeriod] = useState('');
  const [dateKind, setDateKind] = useState('dueDate');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const zones = useMemo(
    () => Array.from(new Set([zone, 'UTC', ...Intl.supportedValuesOf('timeZone')])),
    [zone],
  );
  const last = useRef<{ body: string; clientEventId: string; occurredAt: string } | null>(null);
  function finish(state: State) {
    const confirmed = validateSpace(state, true);
    if (
      declineSharing &&
      confirmed.consents.some(
        (c) => c.enabled || c.granted || !['declined', 'withdrawn'].includes(c.permission),
      )
    ) {
      report(
        'Sharing choices changed on another device. Open your space to review Account & privacy.',
      );
      setDeclineSharing(false);
      return;
    }
    done(confirmed);
  }
  async function save(fields: object) {
    const input = { ...fields, ...(declineSharing ? { declineSharing: true } : {}) };
    if (busy) return;
    report('');
    start(true);
    const body = JSON.stringify(input);
    const next =
      last.current?.body === body
        ? last.current
        : { body, clientEventId: crypto.randomUUID(), occurredAt: new Date().toISOString() };
    last.current = next;
    try {
      const { clientEventId, occurredAt } = next;
      const state = await api<State>(
        'profile/setup',
        { ...input, clientEventId, occurredAt, origin: phone.platform },
        'PUT',
        { 'Idempotency-Key': clientEventId },
      );
      finish(state);
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409) {
        const state = await api<State>('state').catch(() => null);
        if (state?.setup) {
          try {
            return finish(state);
          } catch (failure) {
            report(errorMessage(failure));
            return;
          }
        }
      }
      report(errorMessage(error));
    } finally {
      start(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const when = form.get('date');
    void save({
      timeZone: form.get('zone'),
      goal: goal || null,
      ...(name ? { displayName: name } : {}),
      ...(goal === 'cycle' && period ? { period: { date: period, flow: form.get('flow') } } : {}),
      ...(goal === 'pregnancy' && when ? { [dateKind]: when } : {}),
    });
  }
  if (!__HERSPACE_DEV__ && !capabilities?.setup)
    return (
      <>
        <h1>Check your account</h1>
        <p role="alert">{error || 'Sign in again to confirm this private space.'}</p>
        <button
          className="secondary"
          onClick={() => signOut().catch((e) => report(errorMessage(e)))}
        >
          Sign out
        </button>
      </>
    );
  return (
    <>
      <span className="eyebrow">
        {__HERSPACE_DEV__ ? 'Paired · Local preview' : 'Your private space'}
      </span>
      <h1>
        What would you like to <i>track?</i>
      </h1>
      <p>
        Skip these choices to check in right away. We’ll use this device’s time zone. Leave
        uncertain dates blank.
      </p>
      <form className="form-stack" onSubmit={submit} autoComplete="off">
        <fieldset className="form-stack" disabled={busy}>
          <label>
            Preferred name (optional)
            <input
              name="name"
              maxLength={64}
              placeholder={__HERSPACE_DEV__ ? 'A fictional name' : 'Your preferred name'}
            />
          </label>
          <label>
            Time zone
            <select name="zone" defaultValue={zone}>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <label>
            Tracking goal (optional)
            <select name="goal" value={goal} onChange={(e) => choose(e.target.value)}>
              <option value="">Decide later</option>
              <option value="wellbeing">Everyday wellbeing</option>
              <option value="cycle">My cycle</option>
              <option value="pregnancy">Pregnancy</option>
            </select>
          </label>
          {goal === 'cycle' && (
            <>
              <label>
                Last period start (optional)
                <input
                  type="date"
                  name="period"
                  value={period}
                  onChange={(e) => changePeriod(e.target.value)}
                />
              </label>
              {period && (
                <label>
                  Flow on that day
                  <select
                    name="flow"
                    defaultValue=""
                    required
                    onChange={(event) => {
                      const assessment = periodSafety(event.currentTarget.value, '', false);
                      if (assessment.level === 'urgent') warn(assessment.bannerBody);
                    }}
                  >
                    <option value="">Select the reported flow</option>
                    <option value="spotting">Spotting</option>
                    <option value="light">Light</option>
                    <option value="medium">Medium</option>
                    <option value="heavy">Heavy</option>
                  </select>
                </label>
              )}
            </>
          )}
          {flowWarning && <Urgent message={flowWarning} />}
          {goal === 'pregnancy' && (
            <>
              <label>
                Date to use
                <select value={dateKind} onChange={(e) => setDateKind(e.target.value)}>
                  <option value="dueDate">Estimated due date</option>
                  <option value="lmpDate">First day of your last period</option>
                </select>
              </label>
              <label>
                {dateKind === 'dueDate' ? 'Due date' : 'Period start'} (optional)
                <input key={dateKind} name="date" type="date" />
              </label>
              <small>Pregnancy reminders stay off until you choose them.</small>
            </>
          )}
          <label className="agreement">
            <input
              type="checkbox"
              checked={declineSharing}
              onChange={(event) => setDeclineSharing(event.currentTarget.checked)}
            />
            <span>
              Decline all optional sharing
              <small>
                All seven uses start off. You can review each one in Account &amp; privacy.
              </small>
            </span>
          </label>
          {error && (
            <p role="alert" className="access-error">
              {error}
            </p>
          )}
          {busy && <p role="status">Saving your choices…</p>}
          <button className="primary">
            Continue to Today <ArrowRight size={16} />
          </button>
          <button className="secondary" type="button" onClick={() => save({ timeZone: zone })}>
            Skip for now
          </button>
          <button
            type="button"
            className="text-btn"
            onClick={async () => {
              try {
                await signOut();
              } catch (e) {
                report(errorMessage(e));
              }
            }}
          >
            Sign out
          </button>
        </fieldset>
      </form>
    </>
  );
}
