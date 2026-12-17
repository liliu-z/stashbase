import { useQuery } from '@tanstack/react-query';

import type { SystemTextPort } from '@/features/settings/application/ports';
import { spellcheckLanguagesQuery } from '@/features/settings/application/queries';

export interface SystemTextViewModel {
  readonly spellcheckLanguages: readonly string[];
}

const NO_PORT: SystemTextPort = {
  spellcheckLanguages: async () => [],
};

/** The spellcheck languages this computer offers. */
export function useSystemText(port: SystemTextPort | undefined): SystemTextViewModel {
  const languages = useQuery(spellcheckLanguagesQuery(port ?? NO_PORT));
  return {
    spellcheckLanguages: languages.data ?? [],
  };
}
