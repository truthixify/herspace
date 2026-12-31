import './schema-policy';
import { StrictMode, Suspense, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import './styles/tokens.css';
import './styles/app.css';
import { readSetting } from './storage';
import { Opening } from './access/Frame';

import { captureWebReturn } from './access/authorization';
import { setWebTab, webTab } from './access/webSession';
import { boot, phone } from './native/runtime';
import { launchPhone } from './native/lifecycle';
import { trackKeyboard } from './native/keyboard';
const app = __HERSPACE_DEV__ ? boot(location.pathname).companion : true;
if (!phone.installed)
  document.documentElement.dataset.theme =
    readSetting('herspace-theme') === 'dark' ? 'dark' : 'light';
if (!__HERSPACE_DEV__) captureWebReturn();
launchPhone();
if (app) {
  trackKeyboard(phone.installed);
  window.addEventListener('pagehide', () => {
    document.documentElement.style.visibility = 'hidden';
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    // A restored page may belong to a previous account or contain an interrupted recording.
    if (webTab()) setWebTab(undefined, true);
    location.reload();
  });
}

const entry = (
  __HERSPACE_DEV__ && !app
    ? import('./site/PublicSite')
    : phone.installed
      ? import('./native/PhoneScreen')
      : import('./access/Companion')
).then(
  ({ default: Page }) => <Page />,
  () => <Opening failed />,
);

function Surface() {
  const [page, show] = useState(<Opening />);
  useEffect(() => {
    let active = true;
    void entry.then((next) => {
      if (active) show(next);
    });
    return () => {
      active = false;
    };
  }, []);
  return page;
}

const root = createRoot(document.getElementById('root')!);
flushSync(() =>
  root.render(
    <StrictMode>
      <MotionConfig reducedMotion="user">
        <Suspense fallback={<Opening />}>
          <Surface />
        </Suspense>
      </MotionConfig>
    </StrictMode>,
  ),
);
