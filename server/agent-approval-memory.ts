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
import { isPathWithinWorkspace, isSensitiveAgentReadPath } from './agent-file-permissions.ts';
import { filesystemPath } from './filesystem-path.ts';

export type SessionApprovalKey =
  | { kind: 'project-destructive' }
  | { kind: 'commands'; keys: readonly string[] }
  | { kind: 'external-read'; dir: string }
  | { kind: 'external-write'; dir: string }
  | { kind: 'web-host'; host: string }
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

/** Shared per-chat approval key for StashBase MCP project mutation tools. */
export function stashbaseToolSessionKey(
  tool: string,
  args: Record<string, unknown>,
  cwd: string | null,
  requireAbsolute = false,
): SessionApprovalKey | null | undefined {
  const validPath = (value: unknown): value is string =>
    typeof value === 'string' && (!requireAbsolute || path.isAbsolute(value)) && isPathWithinWorkspace(value, cwd);
  if (tool === 'create_project') return null;
  if (tool === 'move_file') {
    return [args.path, args.new_path].every(validPath) ? { kind: 'project-destructive' } : null;
  }
  if (tool === 'delete_file') {
    return validPath(args.path) ? { kind: 'project-destructive' } : null;
  }
  return undefined;
}

export function fileReadSessionKey(
  raw: unknown,
  cwd: string | null,
  isDirectory: boolean,
): SessionApprovalKey | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const abs = cwd ? filesystemPath.absolute(raw, cwd) : raw;
    // Sensitive paths (credentials, keys, .env) are always allow-once only.
    if (isSensitiveAgentReadPath(abs)) return null;
    const dir = externalDirectoryScope(abs, cwd, isDirectory);
    return dir ? { kind: 'external-read', dir } : null;
  } catch {
    return null;
  }
}

export function fileWriteSessionKey(raw: unknown, cwd: string | null): SessionApprovalKey | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const dir = externalDirectoryScope(raw, cwd, false);
  return dir ? { kind: 'external-write', dir } : null;
}

export class SessionApprovalMemory {
  private projectDestructive = false;
  private readonly commandKeys = new Set<string>();
  private readonly externalReadDirs: string[] = [];
  private readonly externalWriteDirs: string[] = [];
  private readonly webHosts = new Set<string>();
  private readonly toolNames = new Set<string>();

  isAllowed(key: SessionApprovalKey | null): boolean {
    if (!key) return false;
    switch (key.kind) {
      case 'project-destructive':
        return this.projectDestructive;
      case 'commands':
        return key.keys.length > 0 && key.keys.every((item) => this.commandKeys.has(item));
      case 'external-read':
        return this.externalReadDirs.some((dir) => filesystemPath.contains(dir, key.dir));
      case 'external-write':
        return this.externalWriteDirs.some((dir) => filesystemPath.contains(dir, key.dir));
      case 'web-host':
        return this.webHosts.has(key.host);
      case 'tool':
        return this.toolNames.has(key.name);
    }
  }

  grant(key: SessionApprovalKey | null): void {
    if (!key) return;
    switch (key.kind) {
      case 'project-destructive':
        this.projectDestructive = true;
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
      case 'tool':
        this.toolNames.add(key.name);
        break;
    }
  }

  clear(): void {
    this.projectDestructive = false;
    this.commandKeys.clear();
    this.externalReadDirs.length = 0;
    this.externalWriteDirs.length = 0;
    this.webHosts.clear();
    this.toolNames.clear();
  }
}
