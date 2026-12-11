import { useSyncExternalStore } from 'react';

import type { AppearanceSurface } from '@/shared/domain/appearance';

let applied: AppearanceSurface | null = null;
const listeners = new Set<() => void>();
let nativeAppearance: ((surface: AppearanceSurface) => void) | undefined;

/** Stamps the saved reading typography and editor preferences on the document
 *  root. Color scheme always follows the operating system (`light-dark()`). */
export function applyAppearanceSurface(surface: AppearanceSurface): void {
  nativeAppearance?.(surface);
  const root = document.documentElement;
  root.dataset.readingTextSize = String(surface.readingTextSize);
  root.dataset.readingFont = surface.readingFont;
  root.dataset.focusMode = surface.focusMode ? 'on' : 'off';
  applied = surface;
  for (const listener of listeners) listener();
}

/** The surface this window last applied, or null before the first. For code
 *  outside React that has to ask at the moment it acts (an editor plugin
 *  deciding whether to scroll). */
export function appliedAppearance(): AppearanceSurface | null {
  return applied;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAppliedAppearance(): AppearanceSurface | null {
  return useSyncExternalStore(subscribe, appliedAppearance, appliedAppearance);
}

/** Reduced motion as reported by the operating system. */
export function prefersReducedMotion(view: Window | null | undefined): boolean {
  return view?.matchMedia('(prefers-reduced-motion: reduce)').matches ?? true;
}

/** Every surface this window applies (its own change, another window's, or
 *  the startup read) also reaches the desktop, which owns the native chrome
 *  and spellchecker the stylesheet cannot reach. */
export function connectNativeAppearance(report: (surface: AppearanceSurface) => void): () => void {
  nativeAppearance = report;
  return () => {
    if (nativeAppearance === report) nativeAppearance = undefined;
  };
}

let channel: BroadcastChannel | undefined;

function appearanceChannel(): BroadcastChannel | undefined {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  channel ??= new BroadcastChannel('stashbase-appearance');
  return channel;
}

export function publishAppearanceSurface(surface: AppearanceSurface): void {
  applyAppearanceSurface(surface);
  appearanceChannel()?.postMessage(surface);
}

export function subscribeToAppearanceSurface(
  apply: (surface: AppearanceSurface) => void,
): () => void {
  const current = appearanceChannel();
  if (!current) return () => {};
  const onMessage = (event: MessageEvent<AppearanceSurface>) => apply(event.data);
  current.addEventListener('message', onMessage);
  return () => current.removeEventListener('message', onMessage);
}
