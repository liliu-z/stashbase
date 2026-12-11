import type { SystemTextPort } from '@/features/settings/application/ports';
import type { TextServicesBridge } from '@/platform/electron/text-services';

export function createSystemTextAdapter(bridge: TextServicesBridge): SystemTextPort {
  return {
    async spellcheckLanguages() {
      const response = await bridge.spellcheckLanguages();
      return response.ok ? response.languages : [];
    },
  };
}
