/**
 * Per-chat approval memory shared by Auto mode across runtimes.
 *
 * When a user approves a card with "Allow for this chat" (`scope: 'session'`),
 * StashBase remembers that action category or bounded scope for the current
 * open conversation so repeated similar actions do not pop another card.
 * Switching permission modes or closing/reopening the chat clears this memory.
 */
import path from 'node:path';
import { commandApprovalKeys } from './agent-shell-policy.ts';
import { filesystemPath } from './filesystem-path.ts';

export type SessionApprovalKey =
  | { kind: 'project-moves' }
  | { kind: 'project-deletes' }
  | { kind: 'commands'; keys: readonly string[] }
  | { kind: 'external-read'; dir: string }
  | { kind: 'external-write'; dir: string }
  | { kind: 'web-host'; host: string }
  | { kind: 'sensitive-read'; path: string }
  | { kind: 'tool'; name: string };

/** Normalize a file or directory target to its containing directory scope for
 * external-path session memory. */
export function externalDirectoryScope(target: string, cwd: string | null, isDirectory = false): string | null {
  if (!target.trim()) return null;
  try {
    const abs = cwd ? filesystemPath.absolute(target, cwd) : path.resolve(target);
    const scope = isDirectory ? abs : path.dirname(abs);
    return scope || null;
  } catch {
    return null;
  }
}

export function webHostScope(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function commandSessionKey(command: unknown): SessionApprovalKey | null {
  if (typeof command !== 'string') return null;
  const keys = commandApprovalKeys(command);
  return keys ? { kind: 'commands', keys } : null;
}

export class SessionApprovalMemory {
  private projectMoves = false;
  private projectDeletes = false;
  private readonly commandKeys = new Set<string>();
  private readonly externalReadDirs: string[] = [];
  private readonly externalWriteDirs: string[] = [];
  private readonly webHosts = new Set<string>();
  private readonly sensitiveReadPaths: string[] = [];
  private readonly toolNames = new Set<string>();

  isAllowed(key: SessionApprovalKey | null): boolean {
    if (!key) return false;
    switch (key.kind) {
      case 'project-moves':
        return this.projectMoves;
      case 'project-deletes':
        return this.projectDeletes;
      case 'commands':
        return key.keys.length > 0 && key.keys.every((item) => this.commandKeys.has(item));
      case 'external-read':
        return this.externalReadDirs.some((dir) => filesystemPath.contains(dir, key.dir));
      case 'external-write':
        return this.externalWriteDirs.some((dir) => filesystemPath.contains(dir, key.dir));
      case 'web-host':
        return this.webHosts.has(key.host);
      case 'sensitive-read':
        return this.sensitiveReadPaths.some((saved) => filesystemPath.equal(saved, key.path));
      case 'tool':
        return this.toolNames.has(key.name);
    }
  }

  grant(key: SessionApprovalKey | null): void {
    if (!key) return;
    switch (key.kind) {
      case 'project-moves':
        this.projectMoves = true;
        break;
      case 'project-deletes':
        this.projectDeletes = true;
        break;
      case 'commands':
        for (const item of key.keys) this.commandKeys.add(item);
        break;
      case 'external-read':
        if (!this.externalReadDirs.some((dir) => filesystemPath.contains(dir, key.dir))) {
          this.externalReadDirs.push(key.dir);
        }
        break;
      case 'external-write':
        if (!this.externalWriteDirs.some((dir) => filesystemPath.contains(dir, key.dir))) {
          this.externalWriteDirs.push(key.dir);
        }
        break;
      case 'web-host':
        this.webHosts.add(key.host);
        break;
      case 'sensitive-read':
        if (!this.sensitiveReadPaths.some((saved) => filesystemPath.equal(saved, key.path))) {
          this.sensitiveReadPaths.push(key.path);
        }
        break;
      case 'tool':
        this.toolNames.add(key.name);
        break;
    }
  }

  clear(): void {
    this.projectMoves = false;
    this.projectDeletes = false;
    this.commandKeys.clear();
    this.externalReadDirs.length = 0;
    this.externalWriteDirs.length = 0;
    this.webHosts.clear();
    this.sensitiveReadPaths.length = 0;
    this.toolNames.clear();
  }
}
