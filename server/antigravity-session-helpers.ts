import fs from 'node:fs/promises';
import {
  commandSessionKey,
  fileReadSessionKey,
  fileWriteSessionKey,
  stashbaseToolSessionKey,
  webHostScope,
  type SessionApprovalKey,
} from './agent-approval-memory.ts';
import type { AgentAccessMode } from './agent-contract.ts';
import {
  objectValue,
  stringValue,
  type AntigravityLaunch,
  type AntigravityResult,
  type AntigravityStep,
  type ClassifiedTool,
  type JsonObject,
} from './antigravity-protocol.ts';

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
export const SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'start_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'run_workflow',
]);
const SUBAGENT_ID_KEYS = new Set([
  'conversationId',
  'conversation_id',
  'childConversationId',
  'child_conversation_id',
  'subagentConversationId',
  'subagent_conversation_id',
]);
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LABELED_CONVERSATION_PATTERN = /(?:conversation:\/\/|conversation[_ ]?id\s*[:=]\s*["'`]?)([A-Za-z0-9][A-Za-z0-9._-]{0,199})/gi;

export interface AntigravityTurnCompletionState {
  key: string;
  tools: Map<string, { done: boolean }>;
  completionSteps: Map<number, Pick<AntigravityStep, 'type' | 'state'> & { hasText: boolean }>;
  stepError: string;
}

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
      if (tool.web?.kind === 'url') {
        const host = webHostScope(tool.web.url);
        return host ? { kind: 'web-host', host } : null;
      }
      return { kind: 'tool', name: displayName };
    }
    case 'file-read':
    case 'unscoped-read':
      return tool.path
        ? fileReadSessionKey(tool.path, cwd, tool.kind === 'unscoped-read')
        : { kind: 'tool', name: displayName };
    case 'file-write':
      return fileWriteSessionKey(tool.path, cwd);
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

export function toolId(turn: Pick<AntigravityTurnCompletionState, 'key'>, stepIndex: number, subagentConversation?: string): string {
  return subagentConversation
    ? `step-${turn.key}-${subagentConversation}-${stepIndex}`
    : `step-${turn.key}-${stepIndex}`;
}

export function isSafeConversationId(id: string): boolean {
  return SAFE_CONVERSATION_ID.test(id) && !id.includes('..');
}

export function extractSubagentConversationIds(output: string): string[] {
  if (!output) return [];
  const found = new Set<string>();
  const trimmed = output.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      collectJsonConversationIds(JSON.parse(trimmed), found, 0);
    } catch { /* fall through to text patterns */ }
  }
  for (const match of output.matchAll(LABELED_CONVERSATION_PATTERN)) {
    if (match[1] && isSafeConversationId(match[1])) found.add(match[1]);
  }
  for (const match of output.matchAll(UUID_PATTERN)) {
    found.add(match[0]);
  }
  return [...found];
}

function collectJsonConversationIds(value: unknown, found: Set<string>, depth: number): void {
  if (depth > 6 || value == null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectJsonConversationIds(item, found, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value as JsonObject)) {
    if (SUBAGENT_ID_KEYS.has(key) && typeof entry === 'string' && isSafeConversationId(entry)) {
      found.add(entry);
    } else if (entry && typeof entry === 'object') {
      collectJsonConversationIds(entry, found, depth + 1);
    }
  }
}

export function siblingTranscriptPath(transcriptPath: string, childId: string, parentId: string): string | null {
  if (!transcriptPath || !isSafeConversationId(childId) || !isSafeConversationId(parentId)) return null;
  const separator = transcriptPath.includes('\\') && !transcriptPath.includes('/') ? '\\' : '/';
  const parts = transcriptPath.split(/[\\/]/);
  const index = parts.lastIndexOf(childId);
  if (index <= 0) return null;
  const next = [...parts];
  next[index] = parentId;
  return next.join(separator);
}

export async function transcriptReferencesSubagent(filePath: string, childId: string): Promise<boolean> {
  let content: string;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) return false;
    content = await fs.readFile(filePath, 'utf8');
  } catch {
    return false;
  }
  return transcriptTextReferencesSubagent(content, childId);
}

function transcriptTextReferencesSubagent(content: string, childId: string): boolean {
  if (!content.includes(childId)) return false;
  const subagentResultSteps = new Set<number>();
  let pendingNonIndexedResults = 0;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    const entry = objectValue(parsed);
    const type = stringValue(entry.type).toLowerCase();
    const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : typeof entry.stepIndex === 'number' ? entry.stepIndex : null;
    if (Array.isArray(entry.tool_calls)) {
      pendingNonIndexedResults = 0;
      for (const [callIndex, rawCall] of entry.tool_calls.entries()) {
        const call = objectValue(rawCall);
        const toolName = stringValue(call.name).toLowerCase();
        if (!SUBAGENT_TOOLS.has(toolName)) continue;
        const argsText = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
        if (containsConversationToken(argsText, childId)) return true;
        if (stepIndex !== null) subagentResultSteps.add(stepIndex + 1 + callIndex);
        else pendingNonIndexedResults = entry.tool_calls.length;
      }
      continue;
    }
    if (type === 'user_input' || type === 'planner_response') continue;
    const lineTool = (stringValue(entry.tool_name) || stringValue(entry.toolName) || stringValue(entry.name) || type).toLowerCase();
    const isSubagentResult = (stepIndex !== null && subagentResultSteps.has(stepIndex))
      || SUBAGENT_TOOLS.has(lineTool)
      || pendingNonIndexedResults > 0;
    if (pendingNonIndexedResults > 0) pendingNonIndexedResults--;
    if (!isSubagentResult) continue;
    const text = stringValue(entry.content) || stringValue(entry.output) || stringValue(entry.result)
      || (entry.content && typeof entry.content === 'object' ? JSON.stringify(entry.content) : '');
    if (containsConversationToken(text, childId)) return true;
  }
  return false;
}

function containsConversationToken(text: string, id: string): boolean {
  if (!text || !id) return false;
  let offset = 0;
  while (true) {
    const index = text.indexOf(id, offset);
    if (index === -1) return false;
    const before = index > 0 ? text[index - 1]! : '';
    const after = index + id.length < text.length ? text[index + id.length]! : '';
    if (!/[A-Za-z0-9._-]/.test(before) && !/[A-Za-z0-9._-]/.test(after)) return true;
    offset = index + 1;
  }
}

export function isStreamInterruption(message: string): boolean {
  return message.trim().replace(/\s+/g, ' ')
    === 'The stream was interrupted. Please continue the task you were working on.';
}

/** agy can carry an old interruption into later successful results:
 * https://github.com/google-antigravity/antigravity-cli/issues/969
 * Text alone is not proof. Require the current main conversation's final
 * response to be DONE, allowing only completed checkpoints after it. */
export function isRecoveredStreamInterruption(turn: AntigravityTurnCompletionState, result: AntigravityResult): boolean {
  if (result.status !== 'ERROR' || !isStreamInterruption(result.error)
    || (result.finishedReason && result.finishedReason !== 'error')
    || (turn.stepError && !isStreamInterruption(turn.stepError))
    || [...turn.tools.values()].some((tool) => !tool.done)) return false;
  let lastIndex = -1;
  let answered = false;
  for (const [index, step] of turn.completionSteps) {
    if (step.state === 'active' || step.state === 'unknown') return false;
    if (step.type === 'checkpoint' && step.state === 'done') continue;
    if (index > lastIndex) {
      lastIndex = index;
      answered = step.type === 'agent_response' && step.state === 'done' && step.hasText;
    }
  }
  return answered;
}

export function sameLaunch(a: AntigravityLaunch, b: AntigravityLaunch): boolean {
  return a.mode === b.mode && a.model === b.model && a.effort === b.effort;
}

export function isModelSelectionError(message: string): boolean {
  return /\bmodel\b/i.test(message)
    && /(unknown|unavailable|not available|not found|unsupported|invalid|not permitted|does not exist)/i.test(message);
}

export function lastLines(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-3).join('\n').slice(-1_000);
}
