import {
  WINDOW_CONTEXT_RELEASE_CANCELLED_CHANNEL,
  WINDOW_CONTEXT_RELEASE_READY_CHANNEL,
  WINDOW_CONTEXT_RELEASE_PENDING_CHANNEL,
  WINDOW_APPEARANCE_CHANNEL,
  WINDOW_SYNC_CHECK_CHANNEL, WINDOW_SYNC_READY_CHANNEL, windowSyncRequestSchema, windowSyncSubjectSchema, type WindowSyncSubject,
  WINDOW_INPUT_ACTIVITY_CHANNEL,
  WINDOW_PREPARE_CONTEXT_RELEASE_CHANNEL,
  type WindowContextReleaseReason,
  type WindowAppearance,
  windowContextReleaseReadySchema,
  windowContextReleaseRequestSchema,
  windowAppearanceSchema,
  windowInputActivitySchema,
  type WindowInputActivity,
} from '../../shared/protocols/electron/window-lifecycle.ts';

export interface IpcRenderer {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
  on(channel: string, listener: (event: unknown, payload: unknown) => void): void;
}

export interface WindowContextReleaseOptions {
  interactive?: boolean;
  onCancel?: () => void;
}

export interface WindowLifecyclePreload {
  onInputActivity(handler: (kind: WindowInputActivity) => void): () => void;
  onPrepareContextRelease(
    handler: (reason: WindowContextReleaseReason) => boolean | Promise<boolean>,
    options?: WindowContextReleaseOptions,
  ): () => void;
  onSyncCheck(handler: (subject: WindowSyncSubject) => boolean): () => void;
  setAppearance(appearance: WindowAppearance): Promise<void>;
}

export function createWindowLifecyclePreload(ipcRenderer: IpcRenderer): WindowLifecyclePreload {
  const syncHandlers = new Set<(subject: WindowSyncSubject) => boolean>();
  ipcRenderer.on(WINDOW_SYNC_CHECK_CHANNEL, (_event, payload) => {
    const request = windowSyncRequestSchema.safeParse(payload);
    if (!request.success) return;
    let ready = false;
    try {
      const subject = windowSyncSubjectSchema.parse(JSON.parse(request.data.subject));
      ready = syncHandlers.size > 0 && [...syncHandlers].every(handler => handler(subject));
    } catch { /* Unverified renderers hold Sync work. */ }
    void ipcRenderer.invoke(WINDOW_SYNC_READY_CHANNEL, { ...request.data, ready }).catch(() => {});
  });
  const inputHandlers = new Set<(kind: WindowInputActivity) => void>();
  ipcRenderer.on(WINDOW_INPUT_ACTIVITY_CHANNEL, (_event, payload) => {
    const input = windowInputActivitySchema.safeParse(payload);
    if (input.success) for (const handler of inputHandlers) handler(input.data);
  });
  const handlers = new Map<
    (reason: WindowContextReleaseReason) => boolean | Promise<boolean>,
    { interactive: boolean; onCancel?: () => void }
  >();

  const cancelHandlers = (
    entries: Iterable<{ onCancel?: () => void }> = handlers.values(),
  ) => {
    for (const entry of entries) {
      try {
        entry.onCancel?.();
      } catch {
        // Recovery callbacks must not prevent other handlers from unlocking.
      }
    }
  };

  ipcRenderer.on(WINDOW_CONTEXT_RELEASE_CANCELLED_CHANNEL, (_event, payload) => {
    const cancelled = windowContextReleaseRequestSchema.safeParse(payload);
    if (cancelled.success) cancelHandlers();
  });

  ipcRenderer.on(WINDOW_PREPARE_CONTEXT_RELEASE_CHANNEL, (_event, payload) => {
    const request = windowContextReleaseRequestSchema.safeParse(payload);
    if (!request.success) return;
    void (async () => {
      // Run interactive confirmation handlers before non-interactive save locks
      // so a cancelled confirmation never leaves editors locked.
      const ordered = [...handlers.entries()].sort(
        ([, a], [, b]) => Number(b.interactive) - Number(a.interactive),
      );
      let ready = ordered.length > 0;
      const ran: Array<{ onCancel?: () => void }> = [];
      for (const [handler, entry] of ordered) {
        const keepWaiting = () => { void ipcRenderer.invoke(WINDOW_CONTEXT_RELEASE_PENDING_CHANNEL, request.data).catch(() => {}); };
        const heartbeat = entry.interactive ? setInterval(keepWaiting, 1000) : undefined;
        if (entry.interactive) keepWaiting();
        ran.push(entry);
        try {
          if ((await handler(request.data.reason)) !== true) ready = false;
        } catch {
          ready = false;
        } finally { clearInterval(heartbeat); }
        if (!ready) break;
      }
      if (!ready) cancelHandlers(ran);
      try {
        await ipcRenderer.invoke(
          WINDOW_CONTEXT_RELEASE_READY_CHANNEL,
          windowContextReleaseReadySchema.parse({ ...request.data, ready }),
        );
      } catch {
        // Main owns the bounded timeout when acknowledgement cannot cross.
        if (ready) cancelHandlers(ran);
      }
    })();
  });

  const preload: WindowLifecyclePreload = {
    onSyncCheck(handler) {
      syncHandlers.add(handler);
      return () => syncHandlers.delete(handler);
    },
    onInputActivity(handler) {
      inputHandlers.add(handler);
      return () => inputHandlers.delete(handler);
    },
    onPrepareContextRelease(handler, options) {
      handlers.set(handler, {
        interactive: options?.interactive === true,
        ...(options?.onCancel ? { onCancel: options.onCancel } : {}),
      });
      return () => handlers.delete(handler);
    },
    async setAppearance(appearance) {
      await ipcRenderer.invoke(WINDOW_APPEARANCE_CHANNEL, windowAppearanceSchema.parse(appearance));
    },
  };
  return Object.freeze(preload);
}
