import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyAppearance } from '../platform/appearance';
import { installPress } from '../platform/motion';
import { getPreferences } from '../i18n/preferences';
import 'katex/dist/katex.min.css';
import '../styles.css';
import './styles/mobile.css';
import { MobileApp } from './MobileApp';

applyAppearance(getPreferences(), matchMedia('(prefers-color-scheme: dark)').matches);
installPress();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MobileApp />
  </StrictMode>,
);
