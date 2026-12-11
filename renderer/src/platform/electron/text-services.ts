import type { SpellcheckLanguagesResponse } from '@/protocols/electron/text-services';

export interface TextServicesBridge {
  spellcheckLanguages(): Promise<SpellcheckLanguagesResponse>;
}
