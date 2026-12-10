import type { ExactSearchPort } from '@/features/retrieval/application/ports';

import type { SearchBackendRegistry } from './backend';
import { exactSearchBackend } from './exact-backend';

export interface SearchBackendApis {
  readonly exactApi: ExactSearchPort;
}

/** The ways a reader can search a folder, in tab order. Adding one is an
 *  entry here; the surface renders whatever this list contains. */
export function searchBackends({ exactApi }: SearchBackendApis): SearchBackendRegistry {
  return [exactSearchBackend(exactApi)];
}
