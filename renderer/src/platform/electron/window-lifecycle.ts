import type {
  WindowAppearance,
  WindowContextReleaseReason,
  WindowInputActivity,
  WindowSyncSubject,
} from '@/protocols/electron/window-lifecycle';

export interface WindowLifecycleBridge {
  onSyncCheck?(handler: (subject: WindowSyncSubject) => boolean): () => void;
  onInputActivity?(handler: (kind: WindowInputActivity) => void): () => void;
  onPrepareContextRelease(
    handler: (reason: WindowContextReleaseReason) => boolean | Promise<boolean>,
    options?: { interactive?: boolean; onCancel?: () => void },
  ): () => void;
  setAppearance(appearance: WindowAppearance): Promise<void>;
}
