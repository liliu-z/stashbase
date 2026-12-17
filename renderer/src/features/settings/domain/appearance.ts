/**
 * Reading typography and editor preferences.
 */
import type { AppearanceSurface } from '@/shared/domain/appearance';

/** The saved appearance is exactly what a window applies. */
export type AppearancePreferences = AppearanceSurface;

export type AppearanceField = keyof AppearancePreferences;

export type AppearanceChange = Partial<AppearancePreferences>;

export function appearanceChange<Field extends AppearanceField>(
  field: Field,
  value: AppearancePreferences[Field],
): AppearanceChange {
  return { [field]: value } as Pick<AppearancePreferences, Field>;
}

/** The two reading fonts StashBase ships for Markdown prose; code keeps monospace. */
export const READING_FONT_CHOICES: readonly {
  readonly fontFamily: string;
  readonly label: string;
  readonly value: AppearancePreferences['readingFont'];
}[] = [
  { fontFamily: 'var(--font-reading-serif)', label: 'Serif', value: 'serif' },
  { fontFamily: 'var(--font-reading-sans)', label: 'Sans', value: 'sans' },
];

export function isReadingFont(value: string): value is AppearancePreferences['readingFont'] {
  return value === 'serif' || value === 'sans';
}

export const READING_TEXT_SIZE_STEPS = 7;
export const DEFAULT_READING_TEXT_SIZE = 3;
export const READING_TEXT_SIZE_DETAIL = 'Document prose size.';

/** The toggles, in the order the Editor group lists them. */
export const EDITOR_TOGGLES = [
  {
    detail: 'Underline misspelled words and suggest corrections.',
    field: 'spellcheck',
    title: 'Check spelling',
  },
  {
    detail: 'Dim everything but the paragraph you are writing.',
    field: 'focusMode',
    title: 'Focus mode',
  },
  {
    detail: 'Keep the line you are typing in the middle of the window.',
    field: 'typewriterScrolling',
    title: 'Typewriter scrolling',
  },
  {
    detail:
      "Show the document's word and character counts in the corner, and the selection's while text is selected. Each character counts once, spaces included; paragraph breaks don't. Sites such as X may count differently.",
    field: 'wordCount',
    title: 'Word count',
  },
] as const satisfies readonly {
  detail: string;
  field: 'spellcheck' | 'focusMode' | 'typewriterScrolling' | 'wordCount';
  title: string;
}[];

const languageNames =
  typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { languageDisplay: 'standard', type: 'language' })
    : null;

/** "English (United States)" for `en-US`; the code itself where the runtime
 *  cannot name it. */
export function spellcheckLanguageLabel(code: string): string {
  try {
    return languageNames?.of(code) ?? code;
  } catch {
    return code;
  }
}
