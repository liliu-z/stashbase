import {
  commandSessionKey,
  fileReadSessionKey,
  fileWriteSessionKey,
  stashbaseToolSessionKey,
  webHostScope,
  type SessionApprovalKey,
} from './agent-approval-memory.ts';
import { isPathWithinWorkspace } from './agent-file-permissions.ts';
import type { AgentAccessMode } from './agent-contract.ts';
import type { ClassifiedTool } from './antigravity-protocol.ts';

export function antigravityAccessMode(value: unknown): AgentAccessMode {
  return value === 'turbo' ? 'turbo' : 'auto';
}

export function antigravitySessionApprovalKey(
  tool: ClassifiedTool,
  displayName: string,
  cwd: string | null,
): SessionApprovalKey | null {
  switch (tool.kind) {
    case 'command':
      return commandSessionKey(tool.command);
    case 'network': {
      const host = webHostScope(tool.url);
      return host ? { kind: 'web-host', host } : { kind: 'tool', name: displayName };
    }
    case 'file-read':
    case 'search':
      return tool.path
        ? fileReadSessionKey(tool.path, cwd, tool.kind === 'search')
        : { kind: 'tool', name: displayName };
    case 'file-write':
      return fileWriteSessionKey(tool.path, cwd);
    case 'file-destructive':
      return tool.paths.length > 0 && tool.paths.every((target) => isPathWithinWorkspace(target, cwd))
        ? { kind: 'project-destructive' }
        : null;
    case 'stashbase-other': {
      const name = tool.stashbase?.tool ?? '';
      const key = stashbaseToolSessionKey(name, tool.stashbase?.arguments ?? {}, cwd);
      return key !== undefined ? key : { kind: 'tool', name: displayName };
    }
    case 'other':
      return { kind: 'tool', name: displayName };
    default:
      return null;
  }
}

export function isModelSelectionError(message: string): boolean {
  return /\bmodel\b/i.test(message)
    && /(unknown|unavailable|not available|not found|unsupported|invalid|not permitted|does not exist)/i.test(message);
}

export function lastLines(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-3).join('\n').slice(-1_000);
}
