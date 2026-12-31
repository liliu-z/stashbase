import { AsyncLocalStorage } from "node:async_hooks";
import { onCloudAccountChanged } from "../cloud-upload/account-events.ts";

/** Best-effort seam from the existing source and lifecycle authorities. Sync
 * must never turn a successful local transaction into a failed save. */
export type LocalSyncChange = { kind: "saved" | "move" | "delete" | "rescan" };

type Publish = (change: LocalSyncChange) => void;
interface Listener {
  begin(root: string): Publish | undefined;
  hold(root: string): (() => void) | undefined;
  accountChanged(subject: string | undefined, epoch: string): void;
  removed(root: string): void;
  wake(root?: string): void;
}

let listener: Listener | undefined;
// Setup reviews can exist before a registry is created. Invalidate unbound
// handles on removal without persisting local-only paths or changing the
// durable review fingerprint used for retries after restart.
let setupEpoch = 0;
export function localSyncSetupEpoch(): number {
  return setupEpoch;
}
// Sync is available by default, independently of Publish. Connecting a folder
// still requires review. Keep experimental Agent reads explicitly gated.
export function localSyncEnabled(): boolean {
  return process.env.STASHBASE_SYNC_BETA === undefined || process.env.STASHBASE_SYNC_BETA === "1";
}
export function localSyncBetaEnabled(): boolean {
  return process.env.STASHBASE_SYNC_BETA === "1";
}
// This switch limits link actions without hiding grant status or Stop.
export function localShareLinksEnabled(): boolean {
  return localSyncEnabled() && (process.env.STASHBASE_SHARE_BETA === undefined || process.env.STASHBASE_SHARE_BETA === "1");
}
export function hasLocalSyncListener(): boolean {
  return listener !== undefined;
}

const deferredChanges = new AsyncLocalStorage<Array<() => void>>();
export function subscribeLocalSync(next: Listener): () => void {
  if (listener) throw new Error("Local Sync already has a process owner");
  listener = next;
  const unsubscribeAccount = onCloudAccountChanged((subject, epoch) => next.accountChanged(subject, epoch));
  return () => {
    unsubscribeAccount();
    if (listener === next) listener = undefined;
  };
}

function safely(action: () => void): void {
  try {
    action();
  } catch {
    /* Source transactions own their outcome. */
  }
}

/** Capture the owner/generation before a mutation can yield. */
export function beginLocalSyncChange(root: string | null): Publish {
  let publish: Publish | undefined;
  if (root)
    safely(() => {
      publish = listener?.begin(root);
    });
  if (!publish) return () => {};
  return (change) => {
    const notify = () => safely(() => publish?.(change));
    const deferred = deferredChanges.getStore();
    if (deferred) deferred.push(notify);
    else notify();
  };
}

export function localSyncProjectRemoved(root: string): void {
  setupEpoch++;
  safely(() => listener?.removed(root));
}
export function wakeLocalSync(root?: string): void {
  safely(() => listener?.wake(root));
}

/** Cascading rename writes are tentative until the existing disk/link rollback
 * ladder commits. Publish the stable move first, then its link change hints. */
export async function deferLocalSyncChanges<T>(
  operation: () => Promise<T>,
): Promise<{ result: T; publish: () => void }> {
  const changes: Array<() => void> = [];
  const result = await deferredChanges.run(changes, operation);
  return {
    result,
    publish: () => {
      for (const notify of changes.splice(0)) notify();
    },
  };
}

/** Multi-entry local imports may temporarily expose entries that will be rolled
 * back. Suspend background discovery only; normal source saves keep working. */
export function holdLocalSyncDiscovery(root: string | null): () => void {
  let release: (() => void) | undefined;
  if (root)
    safely(() => {
      release = listener?.hold(root);
    });
  return () => safely(() => release?.());
}
