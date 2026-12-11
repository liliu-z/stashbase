/**
 * Shared pending-approval gate and per-chat approval memory across all Agent
 * runtimes and attributed MCP project approvals.
 *
 * One owner manages:
 * - pending approval entries with bounded timeout and AbortSignal retirement,
 * - single-settlement cleanup (no leaked timers or abort listeners),
 * - Auto-mode per-chat memory (`SessionApprovalMemory`), and
 * - atomic "Switch to Turbo" draining of queued approval cards.
 */
import { SessionApprovalMemory, type SessionApprovalKey } from './agent-approval-memory.ts';

interface ManagedEntry<T> {
  value: T;
  cleanup: () => void;
}

interface AddApprovalOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onAbort?: () => void;
  onTimeout?: () => void;
}

export class AgentApprovalGate<T> {
  readonly memory = new SessionApprovalMemory();
  private readonly pending = new Map<string, ManagedEntry<T>>();

  get size(): number {
    return this.pending.size;
  }

  has(id: string): boolean {
    return this.pending.has(id);
  }

  peek(id: string): T | undefined {
    return this.pending.get(id)?.value;
  }

  isAllowed(key: SessionApprovalKey | null | undefined): boolean {
    return this.memory.isAllowed(key ?? null);
  }

  grant(key: SessionApprovalKey | null | undefined): void {
    this.memory.grant(key ?? null);
  }

  clearMemory(): void {
    this.memory.clear();
  }

  add(id: string, value: T, options: AddApprovalOptions = {}): void {
    this.pending.get(id)?.cleanup();
    const { signal, timeoutMs, onAbort, onTimeout } = options;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handleAbort = () => {
      if (!this.take(id)) return;
      onAbort?.();
    };
    const handleTimeout = () => {
      if (!this.take(id)) return;
      onTimeout?.();
    };
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(handleTimeout, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', handleAbort, { once: true });
    this.pending.set(id, {
      value,
      cleanup: () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', handleAbort);
      },
    });
    if (signal?.aborted) handleAbort();
  }

  take(id: string): T | null {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    entry.cleanup();
    return entry.value;
  }

  drain(filter?: (value: T) => boolean): T[] {
    const drained: T[] = [];
    for (const [id, entry] of [...this.pending.entries()]) {
      if (filter && !filter(entry.value)) continue;
      this.pending.delete(id);
      entry.cleanup();
      drained.push(entry.value);
    }
    return drained;
  }

  /** Clear per-chat Auto memory and drain matching queued cards when switching to Turbo. */
  switchToTurbo(
    onApprove: (value: T) => void,
    filter?: (value: T) => boolean,
  ): void {
    this.memory.clear();
    for (const entry of this.drain(filter)) {
      onApprove(entry);
    }
  }

  clear(): void {
    this.drain();
  }
}
