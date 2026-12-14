import { useEffect, useRef } from 'react';

import type { DocumentWindowLifecyclePort } from '@/features/documents/application/ports';
import type { DocumentTabsRuntime } from '@/features/documents/application/tabs-runtime';

export function useDocumentSaveBarrier(
  runtime: DocumentTabsRuntime | null,
  lifecycle: DocumentWindowLifecyclePort,
): void {
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;

  useEffect(() => {
    const unsubscribe = lifecycle.onPrepareContextRelease(
      () => runtimeRef.current?.flush({ lockOnSuccess: true }) ?? true,
      { onCancel: () => runtimeRef.current?.unlockRelease() },
    );
    return () => {
      unsubscribe();
      runtimeRef.current?.unlockRelease();
    };
  }, [lifecycle]);
}
