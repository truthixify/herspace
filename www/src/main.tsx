import './schema-policy';
import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import './styles/tokens.css';
import './styles/app.css';
import { readSetting } from './storage';

import { captureWebReturn } from './access/authorization';
import { boot, phone } from './native/runtime';
import { launchPhone } from './native/lifecycle';
const app = __HERSPACE_DEV__ ? boot(location.pathname).companion : true;
const Surface =
  __HERSPACE_DEV__ && !app
    ? lazy(() => import('./site/PublicSite'))
    : phone.installed
      ? lazy(() => import('./native/PhoneScreen'))
      : lazy(() => import('./access/Companion'));
document.documentElement.dataset.theme =
  readSetting('herspace-theme') === 'dark' ||
  (phone.installed &&
    !readSetting('herspace-theme') &&
    window.matchMedia('(prefers-color-scheme:dark)').matches)
    ? 'dark'
    : 'light';
if (!__HERSPACE_DEV__) captureWebReturn();
launchPhone();
if (app) {
  window.addEventListener('pagehide', () => {
    document.documentElement.style.visibility = 'hidden';
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <Suspense
        fallback={
          <main className="p-6" role="status">
            Opening HerSpace…
          </main>
        }
      >
        <Surface />
      </Suspense>
    </MotionConfig>
  </StrictMode>,
);
