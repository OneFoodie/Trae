import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { loadUiPrefs } from './ui-prefs';
import { applyTheme } from './themes';
import './styles.css';

const initialPrefs = loadUiPrefs();
applyTheme(initialPrefs.theme, initialPrefs.accentColor);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
