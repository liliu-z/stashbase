import { useMemo } from 'react';

import type { ExactSearchPort } from '@/features/retrieval/application/ports';

import { searchBackends } from './search/backends';
import { SearchSurface, type SearchSurfaceProps } from './search/surface';

export interface ProjectSearchProps extends Omit<SearchSurfaceProps, 'backends' | 'folderPath'> {
  activeFolderPath: string;
  exactApi: ExactSearchPort;
}

/** Search over the selected workspace folder, with the shipped set of search
 *  backends bound to their transports. */
export function ProjectSearch({ activeFolderPath, exactApi, ...props }: ProjectSearchProps) {
  const backends = useMemo(() => searchBackends({ exactApi }), [exactApi]);
  return <SearchSurface {...props} backends={backends} folderPath={activeFolderPath} />;
}
