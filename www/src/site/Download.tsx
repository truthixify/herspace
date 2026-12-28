import { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Download,
  MonitorSmartphone,
  Smartphone,
  TabletSmartphone,
} from 'lucide-react';
import type { Downloads } from '../../../src/server/downloads';
import { version } from '../../package.json';

function validated(data: Downloads): Downloads {
  const { android, testFlight } = data;
  const valid = (value: { version: string; build: number }) =>
    /^\d+\.\d+\.\d+$/.test(value.version) && Number.isSafeInteger(value.build) && value.build > 0;
  return {
    android:
      android &&
      valid(android) &&
      android.minSdk === 26 &&
      Number.isSafeInteger(android.bytes) &&
      android.bytes > 0 &&
      /^[a-f0-9]{64}$/.test(android.sha256)
        ? android
        : null,
    testFlight:
      testFlight &&
      valid(testFlight) &&
      /^https:\/\/testflight\.apple\.com\/join\/[a-zA-Z0-9]+$/.test(testFlight.url)
        ? testFlight
        : null,
  };
}
export function DownloadPage() {
  const [release, ready] = useState<Downloads>();
  useEffect(() => {
    const controller = new AbortController();
    fetch('/download/manifest.json', {
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        return validated(await r.json());
      })
      .then(ready)
      .catch(() => {
        if (!controller.signal.aborted) ready({ android: null, testFlight: null });
      });
    return () => controller.abort();
  }, []);
  const droid = release?.android;
  const apple = release?.testFlight;
  return (
    <>
      <header className="page-intro">
        <span className="site-kicker">Download</span>
        <h1>
          HerSpace on <i>your phone.</i>
        </h1>
        <p>
          {__HERSPACE_DEV__
            ? 'The web preview is open. Use fictional details while personal enrollment is closed.'
            : 'Personal enrollment is closed. Verified installation options appear here when available.'}
        </p>
      </header>
      <div className="platforms" aria-live="polite">
        <section>
          <MonitorSmartphone />
          <h2>Web companion</h2>
          <small>Preview · v{version}</small>
          <p>
            Use a recent browser on your phone or computer. Reload for updates. A home screen
            shortcut still opens the website.
          </p>
          <a className="primary" href="/app">
            Open web app <ArrowUpRight size={18} />
          </a>
        </section>
        <section>
          <Smartphone />
          <h2>Android</h2>
          <small>Android 8.0 or later · API 26+</small>
          {droid ? (
            <>
              <strong>
                Version {droid.version} · Build {droid.build}
              </strong>
              <p>
                {droid.bytes.toLocaleString('en-US')} bytes. Compare the checksum before opening the
                package. Return here for updates from the same signer.
              </p>
              <div className="checksum">
                SHA-256 <code>{droid.sha256}</code>
              </div>
              <a className="primary" href="/download/herspace.apk" download="herspace.apk">
                <Download size={18} />
                Download APK
              </a>
            </>
          ) : (
            <p>
              {release
                ? 'No verified Android download is available. Return here for a signed package and its checksum.'
                : 'Checking available builds…'}
            </p>
          )}
        </section>
        <section>
          <TabletSmartphone />
          <h2>iPhone</h2>
          <small>iOS 16 or later</small>
          {apple ? (
            <>
              <strong>
                Version {apple.version} · Build {apple.build}
              </strong>
              <p>Install and update this beta in TestFlight.</p>
              <a className="primary" href={apple.url} rel="noreferrer">
                Join TestFlight <ArrowUpRight size={18} />
              </a>
            </>
          ) : (
            <p>
              {release
                ? 'The iPhone beta is closed. An invitation will appear here after installation is verified through TestFlight.'
                : 'Checking available builds…'}
            </p>
          )}
        </section>
      </div>
      <section className="site-line">
        <h2>Before you begin</h2>
        <div>
          <p>
            {__HERSPACE_DEV__
              ? 'The preview uses simulated providers. Entries in the editable example can persist on this computer. Avoid real health information.'
              : 'Review how your records are stored and which services can receive information before you choose to share.'}
          </p>
          <a href="/privacy" className="site-link">
            Read about privacy <ArrowUpRight size={16} />
          </a>
        </div>
      </section>
    </>
  );
}
