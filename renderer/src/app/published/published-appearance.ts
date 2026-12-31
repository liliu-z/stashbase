/** Browser-local AppearancePort so the published viewer reuses StashBase's native AppearanceMenu. */
import type { AppearancePort } from '@/features/settings/public';
import type { AppearanceSurface } from '@/shared/domain/appearance';
import { applyAppearanceSurface } from '@/shared/runtime/appearance-surface';

const STORAGE_KEY = 'stashbase-published-appearance';

const DEFAULT_APPEARANCE: AppearanceSurface = {
  readingTextSize: 3,
  readingFont: 'serif',
  spellcheck: false,
  spellcheckLanguage: null,
  focusMode: false,
  typewriterScrolling: false,
  wordCount: false,
};

function readStored(): AppearanceSurface {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearanceSurface>;
    const font = parsed.readingFont === 'sans' ? 'sans' : 'serif';
    const size =
      typeof parsed.readingTextSize === 'number' &&
      parsed.readingTextSize >= 1 &&
      parsed.readingTextSize <= 7
        ? parsed.readingTextSize
        : 3;
    return { ...DEFAULT_APPEARANCE, readingFont: font, readingTextSize: size };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

export function createPublishedAppearanceAdapter(): AppearancePort {
  let current = readStored();
  applyAppearanceSurface(current);

  return {
    async load(signal) {
      signal.throwIfAborted();
      applyAppearanceSurface(current);
      return current;
    },
    async update(change, signal) {
      signal.throwIfAborted();
      current = {
        ...current,
        ...(change.readingFont ? { readingFont: change.readingFont } : {}),
        ...(typeof change.readingTextSize === 'number'
          ? { readingTextSize: change.readingTextSize }
          : {}),
      };
      applyAppearanceSurface(current);
      try {
        window.localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            readingFont: current.readingFont,
            readingTextSize: current.readingTextSize,
          }),
        );
      } catch {
        /* Ignore storage errors in restricted browsing contexts. */
      }
      return current;
    },
  };
}
