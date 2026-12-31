import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';

import {
  WINDOW_CONTEXT_RELEASE_CANCELLED_CHANNEL,
  WINDOW_CONTEXT_RELEASE_READY_CHANNEL,
  WINDOW_CONTEXT_RELEASE_PENDING_CHANNEL,
  WINDOW_FULLSCREEN_CHANNEL,
  WINDOW_INPUT_ACTIVITY_CHANNEL,
  WINDOW_LIFECYCLE_CAPABILITY,
  WINDOW_SYNC_CHECK_CHANNEL, WINDOW_SYNC_READY_CHANNEL, windowSyncReadySchema, type WindowSyncSubject,
  WINDOW_PREPARE_CONTEXT_RELEASE_CHANNEL,
  type WindowContextReleaseReason,
  windowContextReleaseReadySchema,
  windowContextReleaseRequestSchema,
  windowFullScreenSchema,
  windowContextReleaseResponseSchema,
} from '../../shared/protocols/electron/window-lifecycle.ts';
import { createAckCoordinator } from '../ack-coordinator.ts';
import { authorizeSender, type SenderAuthorization } from '../project/dialog.ts';

export { WINDOW_LIFECYCLE_CAPABILITY };

interface RenderProcessGoneDetails {
  reason: string;
  exitCode?: number;
}

interface LifecycleWebContents {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  on(event: 'did-finish-load', listener: () => void): void;
  on(
    event: 'render-process-gone',
    listener: (event: unknown, details?: RenderProcessGoneDetails) => void,
  ): void;
}

type LifecycleWindow = BrowserWindow & { webContents: LifecycleWebContents };

export interface RendererCrashRecovery {
  /** Return false while the app is quitting, updating, or running a smoke probe. */
  canRecover?(window: BrowserWindow): boolean;
  /** Reload the crashed renderer and restore its project context. */
  reload(window: BrowserWindow): Promise<unknown> | unknown;
  /** Shown when crashes exceed the automatic reload budget within the window. */
  promptOnRepeatedCrash(
    window: BrowserWindow,
    details: { reason: string; exitCode: number },
  ): Promise<'reload' | 'close' | 'ignore'>;
}

export interface WindowLifecycleDependencies extends SenderAuthorization {
  ipcMain: Pick<IpcMain, 'handle'>;
  isLiveWindow(window: BrowserWindow | null): boolean;
  onCloseBlocked?(): void;
  /** Best-effort host retirement after saves succeed, before sockets disappear. */
  beforeClose?(window: BrowserWindow): Promise<unknown>;
  /** Optional crash recovery for unexpected renderer exits. */
  rendererRecovery?: RendererCrashRecovery;
}

const DEFAULT_MAX_AUTO_RELOADS = 2;
const DEFAULT_AUTO_RELOAD_WINDOW_MS = 30_000;

export function registerWindowLifecycle(
  dependencies: WindowLifecycleDependencies,
  {
    createRequestId,
    timeoutMs,
    maxAutoReloads = DEFAULT_MAX_AUTO_RELOADS,
    autoReloadWindowMs = DEFAULT_AUTO_RELOAD_WINDOW_MS,
    now = Date.now,
  }: {
    createRequestId?: () => string;
    timeoutMs?: number;
    maxAutoReloads?: number;
    autoReloadWindowMs?: number;
    now?: () => number;
  } = {},
) {
  const loaded = new WeakSet<LifecycleWindow>();
  const approvedClose = new WeakSet<LifecycleWindow>();
  const retiredClose = new WeakSet<LifecycleWindow>();
  const closing = new WeakSet<LifecycleWindow>();
  const recovering = new WeakSet<LifecycleWindow>();
  const crashTimestamps = new WeakMap<LifecycleWindow, number[]>();
  const closeDisabled = new WeakMap<LifecycleWindow, boolean>();
  const acks = createAckCoordinator({
    channel: WINDOW_PREPARE_CONTEXT_RELEASE_CHANNEL,
    message: (reason, requestId) => ({ reason, requestId }),
    createRequestId,
    timeoutMs,
  });

  const syncAcks = createAckCoordinator({
    channel: WINDOW_SYNC_CHECK_CHANNEL,
    message: (subject, requestId) => ({ subject, requestId }),
    timeoutMs: 3_000,
  });
  dependencies.ipcMain.handle(WINDOW_SYNC_READY_CHANNEL, (event, input) => {
    const window = authorizeSender(event, dependencies, WINDOW_LIFECYCLE_CAPABILITY);
    const parsed = windowSyncReadySchema.safeParse(input);
    if (window && parsed.success)
      syncAcks.acknowledge(window.webContents.id, parsed.data.requestId, parsed.data.subject, parsed.data.ready);
    return { ok: true };
  });

  const notifyReleaseCancelled = (
    window: LifecycleWindow,
    reason: WindowContextReleaseReason,
  ) => {
    if (window.isDestroyed() || window.webContents.isDestroyed() || !loaded.has(window)) return;
    window.webContents.send(WINDOW_CONTEXT_RELEASE_CANCELLED_CHANNEL, {
      reason,
      requestId: 'cancelled',
    });
  };

  const lockWindowForClose = (window: LifecycleWindow) => {
    if (window.isDestroyed() || closeDisabled.has(window)) return;
    if (typeof window.setEnabled !== 'function') return;
    const wasEnabled = typeof window.isEnabled === 'function' ? window.isEnabled() : true;
    closeDisabled.set(window, wasEnabled);
    if (wasEnabled) window.setEnabled(false);
  };

  const restoreWindowForClose = (window: LifecycleWindow) => {
    const wasEnabled = closeDisabled.get(window);
    if (wasEnabled === undefined) return;
    closeDisabled.delete(window);
    if (!window.isDestroyed() && typeof window.setEnabled === 'function') {
      window.setEnabled(wasEnabled);
    }
  };

  const request = (
    window: LifecycleWindow,
    reason: WindowContextReleaseReason,
  ): Promise<boolean> => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return Promise.resolve(false);
    if (!loaded.has(window)) return Promise.resolve(true);
    return acks.request(window.webContents, reason).then((ready) => {
      if (!ready) notifyReleaseCancelled(window, reason);
      return ready;
    });
  };

  dependencies.ipcMain.handle(WINDOW_CONTEXT_RELEASE_PENDING_CHANNEL, (event: IpcMainInvokeEvent, payload) => {
    const window = authorizeSender(event, dependencies, WINDOW_LIFECYCLE_CAPABILITY);
    const parsed = windowContextReleaseRequestSchema.safeParse(payload);
    if (window && parsed.success) acks.defer(event.sender.id, parsed.data.requestId, parsed.data.reason);
    return windowContextReleaseResponseSchema.parse({ ok: true });
  });

  dependencies.ipcMain.handle(
    WINDOW_CONTEXT_RELEASE_READY_CHANNEL,
    (event: IpcMainInvokeEvent, rawResponse) => {
      const senderWindow = authorizeSender(
        event,
        dependencies,
        WINDOW_LIFECYCLE_CAPABILITY,
      ) as LifecycleWindow | null;
      if (!senderWindow) return windowContextReleaseResponseSchema.parse({ ok: true });
      const response = windowContextReleaseReadySchema.safeParse(rawResponse);
      if (response.success) {
        const acknowledged = acks.acknowledge(
          event.sender.id,
          response.data.requestId,
          response.data.reason,
          response.data.ready,
        );
        if (acknowledged && response.data.ready && response.data.reason === 'window-close') {
          lockWindowForClose(senderWindow);
        }
      }
      return windowContextReleaseResponseSchema.parse({ ok: true });
    },
  );

  const recoverCrashedRenderer = (
    window: LifecycleWindow,
    details?: RenderProcessGoneDetails,
  ) => {
    const recovery = dependencies.rendererRecovery;
    if (!recovery) return;
    const reason = details?.reason ?? 'unknown';
    if (reason === 'clean-exit') return;
    if (closing.has(window) || retiredClose.has(window) || approvedClose.has(window)) return;
    if (recovering.has(window)) return;
    if (window.isDestroyed() || window.webContents.isDestroyed() || !dependencies.isLiveWindow(window)) {
      return;
    }
    if (recovery.canRecover?.(window) === false) return;

    const current = now();
    const recent = (crashTimestamps.get(window) ?? []).filter(
      (timestamp) => current - timestamp < autoReloadWindowMs,
    );
    recovering.add(window);
    void (async () => {
      try {
        if (recent.length < maxAutoReloads) {
          recent.push(current);
          crashTimestamps.set(window, recent);
          await recovery.reload(window);
          return;
        }
        const action = await recovery.promptOnRepeatedCrash(window, {
          reason,
          exitCode: details?.exitCode ?? 0,
        });
        if (window.isDestroyed() || !dependencies.isLiveWindow(window)) return;
        if (closing.has(window) || retiredClose.has(window) || approvedClose.has(window)) return;
        if (recovery.canRecover?.(window) === false) return;
        if (action === 'reload') {
          crashTimestamps.set(window, []);
          await recovery.reload(window);
        } else if (action === 'close') {
          retiredClose.add(window);
          window.close();
        }
      } catch {
        // Best-effort recovery must not turn a renderer crash into an unhandled rejection.
      } finally {
        recovering.delete(window);
      }
    })();
  };

  return {
    async checkSyncEditors(window: LifecycleWindow, subject: WindowSyncSubject): Promise<boolean> {
      if (window.isDestroyed() || window.webContents.isDestroyed() || !loaded.has(window)) return false;
      return syncAcks.request(window.webContents, JSON.stringify(subject));
    },
    attach(window: LifecycleWindow) {
      const webContentsId = window.webContents.id;
      // Chromium reports real input even inside an opaque HTML frame. Authored
      // scripts cannot manufacture this through DOM dispatch or postMessage.
      window.webContents.on('input-event', (_event, input) => {
        if (window.isDestroyed() || window.webContents.isDestroyed()
          || !dependencies.isLiveWindow(window) || !window.isVisible() || !window.isFocused()) return;
        const kind = input.type === 'keyDown' || input.type === 'rawKeyDown' ? 'keyboard'
          : input.type === 'mouseDown' || input.type === 'mouseWheel' ? 'pointer' : null;
        if (kind) window.webContents.send(WINDOW_INPUT_ACTIVITY_CHANNEL, kind);
      });
      // Native fullscreen hides the platform's own chrome, and the shell lays
      // itself out around that chrome, so the state is pushed on every change
      // and once more when a document has loaded and can hear it.
      const pushFullScreen = () => {
        if (window.isDestroyed() || window.webContents.isDestroyed()) return;
        window.webContents.send(
          WINDOW_FULLSCREEN_CHANNEL,
          windowFullScreenSchema.parse({ fullscreen: window.isFullScreen() }),
        );
      };
      window.on('enter-full-screen', pushFullScreen);
      window.on('leave-full-screen', pushFullScreen);
      window.webContents.on('did-finish-load', () => {
        loaded.add(window);
        pushFullScreen();
      });
      window.webContents.on('render-process-gone', (_event, details) => {
        // A gone renderer has already lost its buffers and cannot acknowledge
        // a save barrier. A live but unresponsive renderer still must do so.
        loaded.delete(window);
        acks.settle(webContentsId, true);
        // A reloaded editor must confirm its own state before a Sync write or Trash.
        syncAcks.settle(webContentsId, false);
        recoverCrashedRenderer(window, details);
      });
      window.on('close', (event) => {
        if (retiredClose.has(window)) return;
        const needsSave = !approvedClose.has(window) && loaded.has(window);
        if (!needsSave && !dependencies.beforeClose) return;
        event.preventDefault();
        if (closing.has(window)) return;
        closing.add(window);
        void (needsSave ? request(window, 'window-close') : Promise.resolve(true))
          .catch(() => false)
          .then(async (ready) => {
            if (!ready) {
              restoreWindowForClose(window);
              dependencies.onCloseBlocked?.();
              return;
            }
            if (!dependencies.isLiveWindow(window)) return;
            if (!approvedClose.has(window)) lockWindowForClose(window);
            // A failed/unreachable host cannot retain a window whose saves
            // succeeded. The closed handler still retries context cleanup.
            await dependencies.beforeClose?.(window).catch(() => {});
            if (!dependencies.isLiveWindow(window)) {
              restoreWindowForClose(window);
              return;
            }
            retiredClose.add(window);
            window.close();
          })
          .finally(() => closing.delete(window));
      });
      window.on('closed', () => {
        acks.settle(webContentsId, false);
        syncAcks.settle(webContentsId, false);
      });
    },
    hasLoadedRenderer(window: LifecycleWindow) {
      return loaded.has(window);
    },
    requestContextRelease(window: LifecycleWindow, reason: WindowContextReleaseReason) {
      return request(window, reason);
    },
    approveClose(window: LifecycleWindow) {
      approvedClose.add(window);
    },
    revokeCloseApproval(window: LifecycleWindow) {
      approvedClose.delete(window);
      restoreWindowForClose(window);
      notifyReleaseCancelled(window, 'update-install');
    },
  };
}

export { createSyncNative } from './sync-native.ts';
