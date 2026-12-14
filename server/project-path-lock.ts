/**
 * Unified in-process path concurrency coordinator for StashBase-managed
 * filesystem mutations (text saves, file moves, file deletes, folder
 * create/move/delete, and staged import publication).
 *
 * Guarantees:
 * - Single-path, multi-path (atomic all-or-nothing), and subtree mutual exclusion
 * - Zero deadlocks on symmetric moves (`A -> B` vs `B -> A`)
 * - Re-entrancy within the same async call chain (e.g. link-cascade saves
 *   running inside a held move lock)
 * - Canonical identity resolution (nearest existing ancestor realpath + volume
 *   comparison identity) so symlinks and case/Unicode aliases share one lock
 * - Full concurrency across unrelated paths and unrelated projects
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { filesystemPath } from './filesystem-path.ts';

export type PathLockKind = 'entry' | 'subtree';

export interface PathLockScope {
  /** Absolute filesystem path (need not exist yet). */
  path: string;
  kind: PathLockKind;
}

interface CanonicalScope {
  identity: string;
  kind: PathLockKind;
}

interface ActiveGrant {
  id: number;
  scopes: readonly CanonicalScope[];
}

interface QueuedWaiter {
  id: number;
  scopes: readonly CanonicalScope[];
  grant: () => void;
}

const heldScopesContext = new AsyncLocalStorage<readonly CanonicalScope[]>();

let nextGrantId = 1;
const activeGrants = new Map<number, ActiveGrant>();
const queue: QueuedWaiter[] = [];

/** Resolve a target path to its canonical directory-entry lock identity.
 * Atomic replacement and rename own a directory entry, not the old inode, so
 * we resolve the nearest existing ancestor via realpath and keep any
 * not-yet-created suffix intact before applying volume identity rules. */
export async function canonicalPathLockIdentity(target: string): Promise<string> {
  const normalized = filesystemPath.absolute(target);
  const suffix: string[] = [];
  let current = normalized;
  for (;;) {
    try {
      const physical = await fs.promises.realpath(current);
      const full = suffix.length ? path.join(physical, ...suffix) : physical;
      return filesystemPath.identityAsync(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current) {
        return filesystemPath.identityAsync(normalized);
      }
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isSameOrDescendant(ancestor: string, candidate: string): boolean {
  if (ancestor === candidate) return true;
  if (ancestor.endsWith('/')) return candidate.startsWith(ancestor);
  return candidate.startsWith(`${ancestor}/`);
}

function scopesConflict(a: CanonicalScope, b: CanonicalScope): boolean {
  if (a.identity === b.identity) return true;
  if (a.kind === 'subtree' && isSameOrDescendant(a.identity, b.identity)) return true;
  if (b.kind === 'subtree' && isSameOrDescendant(b.identity, a.identity)) return true;
  return false;
}

function scopeCoveredBy(requested: CanonicalScope, held: readonly CanonicalScope[]): boolean {
  return held.some((owned) => {
    if (owned.identity === requested.identity) {
      return owned.kind === 'subtree' || requested.kind === 'entry';
    }
    return owned.kind === 'subtree' && isSameOrDescendant(owned.identity, requested.identity);
  });
}

function conflictsWithAny(scopes: readonly CanonicalScope[], others: readonly CanonicalScope[]): boolean {
  for (const a of scopes) {
    for (const b of others) {
      if (scopesConflict(a, b)) return true;
    }
  }
  return false;
}

function canGrantNow(scopes: readonly CanonicalScope[], priorWaiters: readonly QueuedWaiter[]): boolean {
  for (const active of activeGrants.values()) {
    if (conflictsWithAny(scopes, active.scopes)) return false;
  }
  for (const waiter of priorWaiters) {
    if (conflictsWithAny(scopes, waiter.scopes)) return false;
  }
  return true;
}

function drainQueue(): void {
  const skipped: QueuedWaiter[] = [];
  for (let i = 0; i < queue.length; ) {
    const waiter = queue[i]!;
    if (canGrantNow(waiter.scopes, skipped)) {
      queue.splice(i, 1);
      activeGrants.set(waiter.id, { id: waiter.id, scopes: waiter.scopes });
      waiter.grant();
    } else {
      skipped.push(waiter);
      i += 1;
    }
  }
}

/** Acquire all requested path scopes atomically and run `operation`.
 * Scopes already owned by an enclosing `withProjectPathLock` in the same async
 * chain are treated as re-entrant and do not re-wait. */
export async function withProjectPathLock<T>(
  scopes: readonly PathLockScope[],
  operation: () => Promise<T>,
): Promise<T> {
  if (scopes.length === 0) return operation();

  const resolved: CanonicalScope[] = await Promise.all(
    scopes.map(async (scope) => ({
      identity: await canonicalPathLockIdentity(scope.path),
      kind: scope.kind,
    })),
  );

  // Deduplicate canonical scopes, promoting entry -> subtree when both name the same identity.
  const dedupedMap = new Map<string, PathLockKind>();
  for (const scope of resolved) {
    const existing = dedupedMap.get(scope.identity);
    if (!existing || scope.kind === 'subtree') dedupedMap.set(scope.identity, scope.kind);
  }
  const canonical: CanonicalScope[] = [...dedupedMap.entries()].map(([identity, kind]) => ({ identity, kind }));

  const held = heldScopesContext.getStore() ?? [];
  const needed = canonical.filter((scope) => !scopeCoveredBy(scope, held));
  if (needed.length === 0) {
    return operation();
  }

  const id = nextGrantId++;
  if (canGrantNow(needed, queue)) {
    activeGrants.set(id, { id, scopes: needed });
  } else {
    await new Promise<void>((resolve) => {
      queue.push({ id, scopes: needed, grant: resolve });
    });
  }

  const nextHeld = held.length ? [...held, ...needed] : needed;
  try {
    return await heldScopesContext.run(nextHeld, operation);
  } finally {
    activeGrants.delete(id);
    drainQueue();
  }
}
