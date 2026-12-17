/** Protect VCS and StashBase internal directories (`.git`, `.hg`, `.stashbase`)
 * against native writes in both Auto and Turbo modes. A PreToolUse hook runs
 * before Claude's permission modes and covers subagent tool calls, while ordinary
 * in-project and external native writes flow through normal session permissions. */
import type { HookCallbackMatcher, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { isOrdinaryProjectRead, isProtectedProjectWriteTarget } from './agent-file-permissions.ts';

const NATIVE_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'] as const;

const PROTECTED_WRITE_REASON =
  'This workspace directory (.git, .hg, or .stashbase) is protected in StashBase and cannot be modified.';

/** Extract a native write tool's target path if this is a native write call. */
export function nativeWriteTargetPath(toolName: string, toolInput: unknown): string | null {
  if (!(NATIVE_WRITE_TOOLS as readonly string[]).includes(toolName)) return null;
  const input = toolInput && typeof toolInput === 'object' ? toolInput as Record<string, unknown> : {};
  const raw = [input.file_path, input.notebook_path, input.path]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return raw ? raw.trim() : null;
}

/** Whether a native write tool's target lands inside a protected project
 * directory (`.git`, `.hg`, `.stashbase`), following symlinks and aliases. */
export async function nativeWriteTargetsProtectedProjectDir(
  toolName: string,
  toolInput: unknown,
  project: string,
  cwd: string = project,
): Promise<boolean> {
  const target = nativeWriteTargetPath(toolName, toolInput);
  if (!target) return false;
  return isProtectedProjectWriteTarget(target, project, cwd);
}

/** Deny native writes into protected project directories; ordinary project
 * writes and external writes continue through the session's permission flow. */
export function projectNativeWriteGuard(
  project: string,
  onDeny?: (toolName: string, toolInput: unknown) => void,
): HookCallbackMatcher {
  return {
    matcher: NATIVE_WRITE_TOOLS.join('|'),
    hooks: [async (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : project;
      if (!await nativeWriteTargetsProtectedProjectDir(input.tool_name, input.tool_input, project, cwd)) return {};
      onDeny?.(input.tool_name, input.tool_input);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: PROTECTED_WRITE_REASON,
        },
      };
    }],
  };
}

export async function isOrdinaryClaudeRead(name: string, input: Record<string, unknown>, project: string, cwd = project): Promise<boolean> {
  void name;
  const target = input.file_path ?? input.path ?? cwd;
  return typeof target === 'string' && isOrdinaryProjectRead(target, project, cwd);
}

/** Protect sensitive and external reads in Auto mode even when Claude's native
 * approval mode would skip canUseTool. Skipped entirely in Turbo mode. */
export function projectNativeReadGuard(
  project: string,
  requireApproval: (toolId: string, cwd: string) => void,
  isTurbo: () => boolean = () => false,
): HookCallbackMatcher {
  return {
    matcher: 'Read|Glob|Grep|LS',
    hooks: [async (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PreToolUse' || isTurbo()) return {};
      const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : project;
      const args = input.tool_input as Record<string, unknown> | null;
      if (await isOrdinaryClaudeRead(input.tool_name, args ?? {}, project, cwd)) return {};
      requireApproval(input.tool_use_id, cwd);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: 'Confirm access to this path before reading.',
        },
      };
    }],
  };
}
