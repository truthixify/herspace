import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import './styles/tokens.css';
import './styles/app.css';
import { AppShell } from './components/AppShell';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <AppShell />
    </MotionConfig>
  </StrictMode>,
);
