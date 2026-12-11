/** What a window applies: reading typography and editor preferences stamped on
 *  the document root as data attributes the stylesheet and editor read. */
export interface AppearanceSurface {
  /** A step from 1 to 7; 3 is the reading font's own size. */
  readonly readingTextSize: number;
  /** Which bundled reading font sets Markdown prose. */
  readonly readingFont: 'serif' | 'sans';
  readonly spellcheck: boolean;
  /** Null follows the system language. */
  readonly spellcheckLanguage: string | null;
  readonly focusMode: boolean;
  readonly typewriterScrolling: boolean;
  readonly wordCount: boolean;
}
