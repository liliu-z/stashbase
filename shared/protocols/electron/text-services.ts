import { z } from 'zod';

import { spellcheckLanguageSchema } from '../http/appearance';

export const TEXT_SERVICES_CAPABILITY = 'text.services';
export const TEXT_SERVICES_SPELLCHECK_LANGUAGES_CHANNEL = 'text-services:spellcheck-languages';

const failureSchema = z
  .object({ ok: z.literal(false), error: z.string().trim().min(1).max(500) })
  .strict();

/** Languages the spellchecker can check. Empty on macOS, whose checker picks
 *  the language itself. */
export const spellcheckLanguagesResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), languages: z.array(spellcheckLanguageSchema).max(500) }).strict(),
  failureSchema,
]);

export type SpellcheckLanguagesResponse = z.infer<typeof spellcheckLanguagesResponseSchema>;
