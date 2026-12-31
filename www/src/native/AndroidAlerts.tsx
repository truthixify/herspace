import { useEffect, useState } from 'react';
import { nativeDevice, type AlertSettings, type SettingTarget } from './runtime';

export function AndroidAlerts({
  wanted,
  enabled,
  refresh,
}: {
  wanted: boolean;
  enabled: boolean;
  refresh: () => Promise<void>;
}) {
  const [settings, update] = useState<AlertSettings>();
  const [error, warn] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    let serial = 0;
    const check = () => {
      const request = ++serial;
      void nativeDevice
        .alertSettings()
        .then((status) => {
          if (active && request === serial) {
            update(status);
            warn('');
          }
        })
        .catch(() => {
          if (active && request === serial) {
            update(undefined);
            warn('Couldn’t check your Android settings. You can still see reminders in Today.');
          }
        });
    };
    check();
    window.addEventListener('herspace-resume', check);
    window.addEventListener('herspace-alert-settings', check);
    return () => {
      active = false;
      window.removeEventListener('herspace-resume', check);
      window.removeEventListener('herspace-alert-settings', check);
    };
  }, [attempt, wanted, enabled]);

  async function open(target: SettingTarget) {
    try {
      await nativeDevice.openAlertSettings({ target });
    } catch {
      warn('Open Android Settings and choose Apps, then HerSpace.');
    }
  }
  const blocked = wanted && settings && !settings.notifications;
  return (
    <>
      {error && (
        <div className="flow">
          <p role="alert">{error}</p>
          <button
            className="secondary"
            onClick={() => {
              retry((n) => n + 1);
              void refresh();
            }}
          >
            Check Android settings again
          </button>
        </div>
      )}
      {blocked && (
        <div className="flow">
          <p role="status">
            Android has turned off notifications for HerSpace. Check Today for reminders.
          </p>
          <button className="secondary" onClick={() => open('alerts')}>
            Open notification settings
          </button>
        </div>
      )}
      {settings?.notifications && wanted && settings.remindersMuted && (
        <div className="flow">
          <p role="status">This phone’s reminder channel is off. Check Today for reminders.</p>
          <button className="secondary" onClick={() => open('reminders')}>
            Review reminder channel
          </button>
        </div>
      )}
      {settings?.notifications && settings.updatesMuted && (
        <div className="flow">
          <p role="status">Android is blocking HerSpace updates. You can still open your inbox.</p>
          <button className="secondary" onClick={() => open('updates')}>
            Review update channel
          </button>
        </div>
      )}
      {settings?.restricted ? (
        <div className="flow">
          <p role="status">
            Android is restricting background activity. Reminders may stop when you leave HerSpace.
            Check Today and reopen the app after a restart.
          </p>
          <button className="secondary" onClick={() => open('app')}>
            Review app battery settings
          </button>
        </div>
      ) : (
        settings?.batterySaver && (
          <p role="status" className="access-note">
            Battery Saver is on. Android may delay alerts. Check Today when you open HerSpace.
          </p>
        )
      )}
    </>
  );
}
