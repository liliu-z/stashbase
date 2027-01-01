import { useQuery, useQueryClient } from '@tanstack/react-query';

import type { FilesPort } from '@/features/workspace/application/ports';
import {
  filesQuery,
  folderListingTruncated,
} from '@/features/workspace/application/queries';
import type { WorkspaceRuntime } from '@/features/workspace/application/runtime';

export function useFiles(runtime: WorkspaceRuntime | null, api: FilesPort) {
  const queryClient = useQueryClient();
  const folderPath = runtime?.scope.folder.path ?? '';
  return useQuery({
    ...filesQuery(api, folderPath, () => {
      if (!runtime || !folderPath) return undefined;
      const truncated = folderListingTruncated(queryClient, folderPath);
      const expand = Object.keys(runtime.store.getState().expanded);
      if (truncated) {
        return { expand, shallow: true };
      }
      return expand.length > 0 ? { expand } : undefined;
    }),
    enabled: runtime !== null,
  });
}
