import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { audioEngine } from './audio/AudioEngine';
import { isWailsDesktop } from './api/client';
import { isCapacitorNative } from './platform/mobileBridge';
import './themes/studio.css';

// Unlock iOS WebKit / Android Chromium AudioContext on the very first user gesture
if (typeof window !== 'undefined') {
  const unlockOnce = () => {
    audioEngine.unlockFromGesture();
  };
  window.addEventListener('pointerdown', unlockOnce, { passive: true, capture: true });
  window.addEventListener('touchend', unlockOnce, { passive: true, capture: true });

  // Register lightweight PWA Service Worker on web origins (never inside Wails desktop or Capacitor native WebView)
  if (
    'serviceWorker' in navigator &&
    !isWailsDesktop() &&
    !isCapacitorNative() &&
    (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
  ) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => {
          reg.addEventListener('updatefound', () => {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', () => {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                window.dispatchEvent(new CustomEvent('tymp:sw-update'));
              }
            });
          });
        })
        .catch(() => {
          // SW registration is optional on non-secure origins
        });
    });
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
