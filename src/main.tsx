import './apiBase';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// PWA / app Android (TWA): registro del service worker solo en producción
if ('serviceWorker' in navigator && import.meta.env.PROD && !import.meta.env.VITE_API_BASE_URL) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* sin soporte o bloqueado: la app sigue funcionando */ });
  });
}
