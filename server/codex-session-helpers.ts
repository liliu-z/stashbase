import { stashbaseToolSessionKey, type SessionApprovalKey } from './agent-approval-memory.ts';
import { usefulMessage } from './codex-approval.ts';
import { stringValue, type JsonObject } from './codex-protocol.ts';
import { errorMessage } from './log.ts';

export function toolOutputDeltaFromParams(params: JsonObject): { id: string; delta: string } | null {
  const id = stringValue(params.itemId)
    || stringValue(params.item_id)
    || stringValue(params.toolUseId)
    || stringValue(params.tool_use_id)
    || stringValue(params.id);
  if (!id) return null;
  const delta = outputDeltaText(params.delta)
    || outputDeltaText(params.output)
    || outputDeltaText(params.text)
    || outputDeltaText(params.chunk);
  if (!delta) return null;
  const stream = stringValue(params.stream);
  return { id, delta: stream && stream !== 'stdout' ? `[${stream}] ${delta}` : delta };
}

function outputDeltaText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const obj = value as JsonObject;
  return stringValue(obj.text) || stringValue(obj.content) || stringValue(obj.output);
}

export function autoApprovalReviewNotice(params: JsonObject): string {
  const review = params.review;
  if (!review || typeof review !== 'object') return '';
  const value = review as JsonObject;
  const status = stringValue(value.status);
  if (status === 'approved' || status === 'inProgress') return '';

  const title = status === 'denied'
    ? 'Automatic approval blocked an action.'
    : status === 'timedOut'
      ? 'Automatic approval review timed out.'
      : status === 'aborted'
        ? 'Automatic approval review was interrupted.'
        : 'Automatic approval review needs attention.';
  const rationale = usefulMessage(value.rationale);
  return rationale ? `${title}\n\n${rationale}` : title;
}

export function isAlreadyIdleInterruptError(err: unknown): boolean {
  return errorMessage(err).trim().toLowerCase() === 'no active turn to interrupt';
}

export function isActiveWriterConflictError(err: unknown): boolean {
  return /\balready has an active writer\b/i.test(errorMessage(err));
}

export function toolNameFromRequest(params: JsonObject): string {
  return [stringValue(params.namespace), stringValue(params.tool)].filter(Boolean).join(':') || 'tool';
}

/** Thread metadata differs slightly across app-server releases and providers.
 * Prefer its persisted model identity; never infer from the current default. */
export function codexThreadModel(thread: JsonObject | undefined, response?: JsonObject): string | undefined {
  if (!thread) return stringValue(response?.model);
  const config = thread.config && typeof thread.config === 'object' ? thread.config as JsonObject : undefined;
  return stringValue(response?.model) || stringValue(thread.model) || stringValue(thread.modelId) || stringValue(config?.model) || undefined;
}

export function codexEffortOption(effort: string | undefined): { effort?: string } {
  return effort ? { effort } : {};
}

export function codexMcpSessionKey(
  approval: { name: string; input: JsonObject },
  cwd: string | null,
): SessionApprovalKey | null {
  const server = stringValue(approval.input.server).toLowerCase();
  const tool = stringValue(approval.input.tool);
  const args = approval.input.arguments && typeof approval.input.arguments === 'object'
    ? approval.input.arguments as JsonObject : {};
  if (server === 'stashbase') {
    const key = stashbaseToolSessionKey(tool, args, cwd);
    if (key !== undefined) return key;
  }
  return approval.name ? { kind: 'tool', name: approval.name } : null;
}
