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
    const unsubscribeSync = lifecycle.onSyncCheck?.(({ path }) => {
      const current = runtimeRef.current;
      return current ? current.hasPendingSyncEdits?.(path) === false : false;
    });
    const unsubscribe = lifecycle.onPrepareContextRelease(
      () => runtimeRef.current?.flush({ lockOnSuccess: true }) ?? true,
      { onCancel: () => runtimeRef.current?.unlockRelease() },
    );
    return () => {
      unsubscribe();
      unsubscribeSync?.();
      runtimeRef.current?.unlockRelease();
    };
  }, [lifecycle]);
}
