import {
  type SpellcheckLanguagesResponse,
  spellcheckLanguagesResponseSchema,
  TEXT_SERVICES_SPELLCHECK_LANGUAGES_CHANNEL,
} from '../../shared/protocols/electron/text-services.ts';

export interface IpcRenderer {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}

export interface TextServicesPreload {
  spellcheckLanguages(): Promise<SpellcheckLanguagesResponse>;
}

export function createTextServicesPreload(ipcRenderer: IpcRenderer): TextServicesPreload {
  const preload: TextServicesPreload = {
    async spellcheckLanguages() {
      const parsed = spellcheckLanguagesResponseSchema.safeParse(
        await ipcRenderer.invoke(TEXT_SERVICES_SPELLCHECK_LANGUAGES_CHANNEL),
      );
      return parsed.success
        ? parsed.data
        : { ok: false, error: 'The spellcheck language list was invalid.' };
    },
  };
  return Object.freeze(preload);
}
