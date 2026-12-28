import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import './styles/tokens.css';
import './styles/app.css';
import { readSetting } from './storage';

const app = location.pathname === '/app' || location.pathname.startsWith('/app/');
const Surface = app
  ? lazy(() => import('./access/Companion'))
  : lazy(() => import('./site/PublicSite'));
document.documentElement.dataset.theme =
  readSetting('herspace-theme') === 'dark' ? 'dark' : 'light';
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
