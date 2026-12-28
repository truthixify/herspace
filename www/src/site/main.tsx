import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import '../styles/tokens.css';
import '../styles/app.css';
import { readSetting } from '../storage';
import PublicSite from './PublicSite';

document.documentElement.dataset.theme =
  readSetting('herspace-theme') === 'dark' ? 'dark' : 'light';
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <PublicSite />
    </MotionConfig>
  </StrictMode>,
);
