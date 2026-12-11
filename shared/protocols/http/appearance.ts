import { z } from 'zod';

/** Document text size as a step on the reading menu's slider; the
 *  stylesheet maps each step to a multiple of the reading font's base size. */
const READING_TEXT_SIZE_STEPS = 7;
const readingTextSizeSchema = z.number().int().min(1).max(READING_TEXT_SIZE_STEPS);

/** Which bundled reading font sets Markdown prose. */
const readingFontSchema = z.enum(['serif', 'sans']);

/** A spellchecker language as Chromium names it (`en-US`, `pt-BR`, `fr`). */
export const spellcheckLanguageSchema = z
  .string()
  .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/u);

/** `GET /api/appearance` and the `PUT` echo. The response strips: an unknown
 *  or retired key has no reader in this build, and carrying it forward is dead weight. */
export const appearancePreferencesSchema = z
  .object({
    readingTextSize: readingTextSizeSchema,
    readingFont: readingFontSchema,
    spellcheck: z.boolean(),
    /** Null follows the system language. Ignored on macOS, whose checker
     *  detects the language itself. */
    spellcheckLanguage: spellcheckLanguageSchema.nullable(),
    focusMode: z.boolean(),
    typewriterScrolling: z.boolean(),
    wordCount: z.boolean(),
  })
  .strip();

/** The write is partial because one row's change is one field on the wire, and
 *  strict because it reaches durable configuration. */
export const appearancePreferencesRequestSchema = appearancePreferencesSchema
  .partial()
  .strict();

export const appearanceFailureSchema = z
  .object({ error: z.string().trim().min(1).max(500) })
  .passthrough();

export type AppearancePreferencesWire = z.infer<typeof appearancePreferencesSchema>;

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferencesWire = {
  readingTextSize: 3,
  readingFont: 'serif',
  spellcheck: true,
  spellcheckLanguage: null,
  focusMode: false,
  typewriterScrolling: false,
  wordCount: false,
};

/** Resolves stored preferences field by field, so one hand-edited or retired
 *  value falls back to its default without discarding the reader's others. */
export function normalizeAppearancePreferences(value: unknown): AppearancePreferencesWire {
  const raw: Record<string, unknown> =
    value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  const fields = appearancePreferencesSchema.shape;
  const resolved: Record<string, unknown> = {};
  for (const key of Object.keys(fields) as (keyof AppearancePreferencesWire)[]) {
    const parsed = fields[key].safeParse(raw[key]);
    resolved[key] = parsed.success ? parsed.data : DEFAULT_APPEARANCE_PREFERENCES[key];
  }
  return appearancePreferencesSchema.parse(resolved);
}
