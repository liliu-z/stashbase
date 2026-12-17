'use client';

// Adapted from Lina by SameerJS6 (https://lina.sameer.sh) — use-has-primary-touch.
// Detects touch-primary devices (coarse pointer + touch points), updating live
// on pointer-mode and media-query changes. Shared via a single module-level
// subscription so mounting hundreds of messages attaches only one global listener.

import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let snapshot = false;
let controller: AbortController | null = null;

function readTouchPrimary(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const prefersTouch = window.matchMedia('(pointer: coarse)').matches;
  return hasTouch && prefersTouch;
}

function updateSnapshot() {
  const next = readTouchPrimary();
  if (next === snapshot) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== 'undefined') {
    snapshot = readTouchPrimary();
    controller = new AbortController();
    const { signal } = controller;
    if (typeof window.matchMedia === 'function') {
      window.matchMedia('(pointer: coarse)').addEventListener('change', updateSnapshot, { signal });
    }
    window.addEventListener('pointerdown', updateSnapshot, { signal });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && controller) {
      controller.abort();
      controller = null;
    }
  };
}

function getSnapshot(): boolean {
  return snapshot;
}

function getServerSnapshot(): boolean {
  return false;
}

export function useTouchPrimary() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
