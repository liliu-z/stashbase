/** Claude keeps its native write tools for requested files outside the
 * project. Inside it, text changes go through StashBase's versioned file
 * tools. A PreToolUse hook enforces that split: hooks run before Claude's
 * permission modes, so Edit and Auto cannot approve an in-project native
 * write first, and they also cover subagent tool calls. */
import type { HookCallbackMatcher, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';
import { isOrdinaryProjectRead } from './agent-file-permissions.ts';

const NATIVE_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'] as const;

const PROJECT_NATIVE_WRITE_REASON =
  'This path is inside the StashBase project. Use the StashBase MCP `edit_file` tool to change an existing project file or `write_file` to create one. Native write tools are only for requested files outside the project.';

/** Whether a native write tool's target resolves inside the bound project.
 * A relative target resolves against the tool's working directory. Links and
 * directory aliases are followed, so a path that only reaches the project
 * through them still counts, and one that leaves it does not. */
export async function nativeWriteTargetsProject(
  toolName: string,
  toolInput: unknown,
  project: string,
  cwd: string = project,
): Promise<boolean> {
  if (!(NATIVE_WRITE_TOOLS as readonly string[]).includes(toolName)) return false;
  const input = toolInput && typeof toolInput === 'object' ? toolInput as Record<string, unknown> : {};
  const raw = [input.file_path, input.notebook_path, input.path]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (!raw) return false;
  let target: string;
  try {
    target = filesystemPath.absolute(raw.trim(), cwd);
  } catch {
    return false;
  }
  const projectReal = await realLandingPathAsync(project) ?? project;
  const targetReal = await realLandingPathAsync(target) ?? target;
  return filesystemPath.containsAsync(projectReal, targetReal);
}

/** Deny in-project native writes; anything else continues through the
 * session's permission mode and approval callback unchanged. */
export function projectNativeWriteGuard(project: string): HookCallbackMatcher {
  return {
    matcher: NATIVE_WRITE_TOOLS.join('|'),
    hooks: [async (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : project;
      if (!await nativeWriteTargetsProject(input.tool_name, input.tool_input, project, cwd)) return {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: PROJECT_NATIVE_WRITE_REASON,
        },
      };
    }],
  };
}

export async function isOrdinaryClaudeRead(name: string, input: Record<string, unknown>, project: string, cwd = project): Promise<boolean> {
  const target = input.file_path ?? input.path ?? cwd;
  if (typeof target !== 'string' || !await isOrdinaryProjectRead(target, project, cwd)) return false;
  // A recursive native content search can include protected descendants.
  return name !== 'Grep' || (await fs.promises.stat(filesystemPath.absolute(target, cwd)).catch(() => null))?.isFile() === true;
}

/** Protect reads even when the native approval mode would skip canUseTool. */
export function projectNativeReadGuard(project: string, requireApproval: (toolId: string, cwd: string) => void): HookCallbackMatcher {
  return {
    matcher: 'Read|Glob|Grep|LS',
    hooks: [async (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PreToolUse') return {};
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
