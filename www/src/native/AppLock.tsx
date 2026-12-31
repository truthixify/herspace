import { useEffect, useState } from 'react';
import { nativeDevice, phone, type PrivacyState } from './runtime';
import { effectiveWindow } from './offline';
import { usePending } from './drafts';

const choices = [
  [-1, 'Off'],
  [0, 'Immediately'],
  [60, 'After one minute'],
  [300, 'After five minutes'],
] as const;
export function AppLock() {
  const book = usePending()?.book;
  const window = book && effectiveWindow(book, phone.pairing);
  const [status, set] = useState<PrivacyState>();
  const [busy, wait] = useState(false);
  const [notice, say] = useState('');
  useEffect(() => {
    void nativeDevice
      .privacy()
      .then(set)
      .catch(() => say('Couldn’t check app lock on this phone.'));
  }, []);
  async function save(delay: number) {
    wait(true);
    say('');
    try {
      set(await nativeDevice.authenticate({ delay }));
      say('App lock updated.');
    } catch {
      say('Verification cancelled or unavailable. Your setting is unchanged.');
    } finally {
      wait(false);
    }
  }
  return (
    <section className="form-stack">
      <h3>App lock</h3>
      <p>App previews stay covered. Reconnect before reopening history.</p>
      <h3>Offline entries</h3>
      <p>
        {window ? (
          <>
            After device unlock, save check-ins and eligible movements for up to{' '}
            {window.access.minutes} {window.access.minutes === 1 ? 'minute' : 'minutes'} after
            verification. This window ends {new Date(window.access.until).toLocaleString()}. Verify
            with your phone’s screen lock when prompted, even when app lock is off. Reconnect to
            sync. A disconnected phone learns about access changes when it comes back online.
          </>
        ) : (
          'A connection is required to verify new entries. Any saved entries stay protected until you reconnect.'
        )}
      </p>
      {status && (
        <>
          <label>
            Lock after leaving HerSpace
            <select
              disabled={busy || !status.available}
              value={status.delay}
              onChange={(e) => void save(Number(e.target.value))}
            >
              {choices.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <p>
            {!status.available
              ? 'Set up a screen lock in your phone settings to use this feature.'
              : status.biometric
                ? 'Unlock with biometrics or your phone’s passcode.'
                : 'Unlock using your phone’s screen lock.'}
          </p>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
