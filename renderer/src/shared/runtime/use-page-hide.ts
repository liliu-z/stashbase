import { useEffect } from 'react';

/** Runs a cleanup callback as soon as the window starts unloading. */
export function usePageHide(callback: () => void, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('pagehide', callback);
    return () => window.removeEventListener('pagehide', callback);
  }, [callback, enabled]);
}
