/** Reveals a project folder in the OS file manager, cancelling any earlier
 *  in-flight request if the reader asks again or leaves the screen. */
import { useMutation } from '@tanstack/react-query';

import type { ProjectRegistryPort } from '@/features/workspace/application/ports';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export function useRevealFolder(api: ProjectRegistryPort) {
  const signalFor = useRequestSignals<'reveal'>();
  return useMutation({
    mutationFn: (path: string) => api.revealFolder(path, signalFor('reveal')),
  });
}
