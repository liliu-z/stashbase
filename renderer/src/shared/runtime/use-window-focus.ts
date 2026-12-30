import { useEffect } from 'react';

/** Desktop app switching can focus a window without changing its visibility. */
export function useWindowFocus(callback: () => void, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('focus', callback);
    return () => window.removeEventListener('focus', callback);
  }, [callback, enabled]);
}

/** Local interactive activity for services with a lower idle polling cadence. */
export function useWindowActivity(callback: () => void, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('pointerdown', callback);
    window.addEventListener('keydown', callback);
    window.addEventListener('focus', callback);
    return () => {
      window.removeEventListener('pointerdown', callback);
      window.removeEventListener('keydown', callback);
      window.removeEventListener('focus', callback);
    };
  }, [callback, enabled]);
}
