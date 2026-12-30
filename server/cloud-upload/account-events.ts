type AccountListener = (subject: string | undefined, epoch: string) => void;

const listeners = new Set<AccountListener>();

export function onCloudAccountChanged(listener: AccountListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyCloudAccountChanged(subject: string | undefined, epoch: string): void {
  for (const listener of [...listeners]) {
    try {
      listener(subject, epoch);
    } catch {
      /* Account change hooks are best-effort and must not block sign-out. */
    }
  }
}
