/** Protect VCS and StashBase internal directories (`.git`, `.hg`, `.stashbase`)
 * against native writes in both Auto and Turbo modes. A PreToolUse hook runs
 * before Claude's permission modes and covers subagent tool calls, while ordinary
 * in-project and external native writes flow through normal session permissions. */
import type { HookCallbackMatcher, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import {
  isAllowedAgentFileRead,
  isOrdinaryProjectRead,
  isOrdinaryTempRead,
  isProtectedProjectWriteTarget,
} from './agent-file-permissions.ts';

const NATIVE_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'] as const;
const NON_WRITE_GUARD_EXEMPT_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch',
  'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
  'TodoRead', 'TaskList', 'TaskGet', 'AskUserQuestion',
]);
const WRITE_TOOL_NAME_PATTERN = /(?:write|edit|patch|create|save|replace|modify|delete|remove|rename|move|append|insert|update)/i;
const WRITE_PAYLOAD_KEYS = [
  'content', 'new_string', 'newString', 'new_text', 'newText',
  'edits', 'patch', 'new_source', 'newSource', 'replacement',
] as const;
const WRITE_TARGET_KEYS = [
  'file_path', 'notebook_path', 'path', 'filePath', 'Path',
  'target_file', 'targetFile', 'target_path', 'targetPath',
  'destination', 'new_path', 'old_path', 'file',
] as const;

function looksLikePatchContent(value: unknown): boolean {
  return typeof value === 'string' && (value.includes('\n') || /^(?:---|@@|\*\*\*)/m.test(value));
}

function isConfirmedWriteTool(toolName: string, toolInput: unknown): boolean {
  if ((NATIVE_WRITE_TOOLS as readonly string[]).includes(toolName)) return true;
  if (WRITE_TOOL_NAME_PATTERN.test(toolName)) return true;
  if (!toolInput || typeof toolInput !== 'object') return false;
  const input = toolInput as Record<string, unknown>;
  return WRITE_PAYLOAD_KEYS.some((key) => input[key] !== undefined) || looksLikePatchContent(input.diff);
}

const PROTECTED_WRITE_REASON =
  'This workspace directory (.git, .hg, or .stashbase) is protected in StashBase and cannot be modified.';

function candidateWritePaths(toolInput: unknown): string[] {
  const input = toolInput && typeof toolInput === 'object' ? toolInput as Record<string, unknown> : {};
  const paths: string[] = [];
  for (const key of WRITE_TARGET_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      const trimmed = value.trim();
      if (!paths.includes(trimmed)) paths.push(trimmed);
    }
  }
  return paths;
}

/** Extract a native write tool's target path if this is a native write call. */
export function nativeWriteTargetPath(toolName: string, toolInput: unknown): string | null {
  if (!(NATIVE_WRITE_TOOLS as readonly string[]).includes(toolName)) return null;
  return candidateWritePaths(toolInput)[0] ?? null;
}

/** Whether a confirmed native write tool (known write tools, write-named tools,
 * or tools carrying write payloads) targets a protected project directory
 * (`.git`, `.hg`, `.stashbase`), following symlinks and aliases. Unrecognized
 * read/inspect tools without write semantics are never hard-denied. */
export async function nativeWriteTargetsProtectedProjectDir(
  toolName: string,
  toolInput: unknown,
  project: string,
  cwd: string = project,
): Promise<boolean> {
  if (NON_WRITE_GUARD_EXEMPT_TOOLS.has(toolName) || toolName.startsWith('mcp__')) return false;
  if (!isConfirmedWriteTool(toolName, toolInput)) return false;
  const targets = candidateWritePaths(toolInput);
  for (const target of targets) {
    if (await isProtectedProjectWriteTarget(target, project, cwd)) return true;
  }
  return false;
}

/** Deny native writes into protected project directories; ordinary project
 * writes and external writes continue through the session's permission flow.
 * Matches all non-exempt tools so future renamed or new file-mutation tools
 * cannot bypass protected directory checks. */
export function projectNativeWriteGuard(
  project: string,
  onDeny?: (toolName: string, toolInput: unknown) => void,
): HookCallbackMatcher {
  return {
    matcher: '*',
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
  const target = input.file_path ?? input.path ?? cwd;
  if (typeof target !== 'string') return false;
  return name === 'Read'
    ? isAllowedAgentFileRead(target, project, cwd)
    : (await isOrdinaryProjectRead(target, project, cwd)) || (await isOrdinaryTempRead(target, project, cwd));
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
