import type { IpcMain, IpcMainInvokeEvent } from 'electron';

import {
  type SpellcheckLanguagesResponse,
  spellcheckLanguagesResponseSchema,
  TEXT_SERVICES_CAPABILITY,
  TEXT_SERVICES_SPELLCHECK_LANGUAGES_CHANNEL,
} from '../../shared/protocols/electron/text-services.ts';
import { spellcheckLanguageSchema } from '../../shared/protocols/http/appearance.ts';
import { authorizeSender, type SenderAuthorization } from '../project/dialog.ts';

export { TEXT_SERVICES_CAPABILITY };

export interface TextServicesDependencies extends SenderAuthorization {
  ipcMain: Pick<IpcMain, 'handle'>;
  spellcheckLanguages(): readonly string[];
}

export function registerTextServices(dependencies: TextServicesDependencies): void {
  dependencies.ipcMain.handle(
    TEXT_SERVICES_SPELLCHECK_LANGUAGES_CHANNEL,
    (event: IpcMainInvokeEvent): SpellcheckLanguagesResponse => {
      if (!authorizeSender(event, dependencies, TEXT_SERVICES_CAPABILITY)) {
        return { ok: false, error: 'This window cannot list spellcheck languages.' };
      }
      const languages = dependencies
        .spellcheckLanguages()
        .filter((language) => spellcheckLanguageSchema.safeParse(language).success);
      return spellcheckLanguagesResponseSchema.parse({ ok: true, languages });
    },
  );
}
