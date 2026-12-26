import type { DocumentWindowLifecyclePort } from '@/features/documents/application/ports';
import type { WindowLifecycleBridge } from '@/platform/electron/window-lifecycle';

export function createDocumentWindowLifecycleAdapter(
  bridge: WindowLifecycleBridge,
): DocumentWindowLifecyclePort {
  return {
    ...(bridge.onSyncCheck ? { onSyncCheck: bridge.onSyncCheck } : {}),
    onPrepareContextRelease: (handler, options) =>
      bridge.onPrepareContextRelease(
        (reason) => handler(reason === 'update-install' ? 'update' : 'close'),
        options,
      ),
  };
}
