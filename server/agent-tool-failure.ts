import type { DiagnosticContext } from '../shared/protocols/http/telemetry.ts';

type ToolFailureKind = NonNullable<DiagnosticContext['tool_failure_kind']>;

/** Host-only evidence from a terminal native tool frame. The renderer still
 * receives its existing display text, and telemetry never serializes this object. */
export interface ToolFailureEvidence {
  status?: string;
  exitCode?: number;
  error?: unknown;
  text?: string;
}

function failureStatus(status: unknown): ToolFailureKind | undefined {
  switch (typeof status === 'string' ? status.toLowerCase() : '') {
    case 'declined':
    case 'denied':
    case 'rejected': return 'permission_denied';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'aborted': return 'cancelled';
    case 'timeout':
    case 'timedout':
    case 'timed_out': return 'timeout';
    default: return undefined;
  }
}

export function isFailedToolStatus(status: string): boolean {
  return status.toLowerCase() === 'failed' || status.toLowerCase() === 'error' || failureStatus(status) !== undefined;
}

// Only fixed, recognized native codes (and bounded JSON-RPC error numbers)
// can leave the host. An arbitrary upstream code string can contain user data.
const SAFE_TOOL_ERROR_CODES = new Set([
  'ENOENT', 'FILE_NOT_FOUND', 'FOLDER_NOT_FOUND', 'EACCES', 'EPERM', 'READ_APPROVAL_REQUIRED', 'READ_APPROVAL_STALE',
  'ETIMEDOUT', 'ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT', 'TIMEOUT', 'EEXIST', 'FILE_CHANGED', 'EDIT_MISMATCH',
  'EDIT_AMBIGUOUS', 'CONVERSION_NOT_READY', 'CONVERSION_FAILED', 'PROJECT_PATH_OUTSIDE', 'PROJECT_SCOPE_MISMATCH',
  'FOLDER_REQUIRED', 'FILE_PATH_REQUIRED', 'DERIVED_NOTE_HIDDEN', 'DERIVED_PATH_FORBIDDEN', 'SESSION_UNAVAILABLE',
  'UNSUPPORTED_FORMAT', 'NOT_REGULAR_FILE', 'FILE_TOO_LARGE', 'INVALID_UTF8', 'BINARY_FILE', 'EISDIR',
  'INVALID_ARGUMENTS', 'INVALID_TEXT_CONTENT', 'INVALID_FILE_WRITE', 'INVALID_SEARCH_TYPES', 'INVALID_SEARCH_MODE',
  'SEMANTIC_SEARCH_RETIRED', 'CANCELLED', 'CANCELED', 'ABORTED', 'ABORT_ERR',
]);

function safeErrorCode(raw: unknown): string | undefined {
  if (typeof raw === 'string' && SAFE_TOOL_ERROR_CODES.has(raw)) return raw;
  const numeric = typeof raw === 'number' || (typeof raw === 'string' && /^-\d{5}$/.test(raw)) ? Number(raw) : NaN;
  return Number.isInteger(numeric) && numeric >= -32768 && numeric <= -32000 ? String(numeric) : undefined;
}

type FailureReason = { kind: ToolFailureKind; errorCode?: string; hasExplicitCode?: boolean };

function errorEnvelope(value: unknown): FailureReason {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'unknown' };
  const root = value as Record<string, unknown>;
  const error = root.error && typeof root.error === 'object' && !Array.isArray(root.error)
    ? root.error as Record<string, unknown> : root;
  const rawCode = error.code ?? error.errorCode ?? error.error_code;
  const errorCode = safeErrorCode(rawCode);
  const codeKind = errorCode === '-32602' ? 'invalid_arguments'
    : typeof rawCode === 'string' ? toolFailurePrefix(rawCode) : 'unknown';
  const message = error.message ?? (typeof error.error === 'string' ? error.error : undefined);
  const kind = codeKind !== 'unknown' ? codeKind : typeof message === 'string' ? toolFailurePrefix(message) : 'unknown';
  return { kind, errorCode, hasExplicitCode: typeof rawCode === 'string' || typeof rawCode === 'number' };
}

/** Inspect only explicit error envelopes or the leading failure text. */
function failureContent(content: string): FailureReason {
  if (content.trimStart().startsWith('{') && content.length <= 16_384) {
    try {
      const reason = errorEnvelope(JSON.parse(content));
      if (reason.kind !== 'unknown' || reason.hasExplicitCode) return reason;
    } catch { /* Malformed result text stays unrecognized. */ }
  }
  const prefix = content.slice(0, 256).trimStart().replace(/^Error:\s*/i, '');
  const errorCode = safeErrorCode(prefix.match(/^(?:MCP error )?([A-Z][A-Z0-9_]+|-\d{5})\b/)?.[1]);
  return { kind: toolFailurePrefix(content), errorCode, hasExplicitCode: errorCode !== undefined };
}

export function classifyToolFailure(content: string, evidence?: ToolFailureEvidence, interrupted = false) {
  const structured = typeof evidence?.error === 'string' ? failureContent(evidence.error) : errorEnvelope(evidence?.error);
  const explicitText: FailureReason = typeof evidence?.text === 'string' ? failureContent(evidence.text) : { kind: 'unknown' };
  const displayReason = failureContent(content);
  const exitCode = Number.isSafeInteger(evidence?.exitCode) ? evidence?.exitCode : undefined;
  let kind = failureStatus(evidence?.status)
    ?? [structured.kind, explicitText.kind, displayReason.kind].find(value => value !== 'unknown')
    ?? 'unknown';
  // A real timeout or another explicit failure remains observable even if
  // the user clicked Stop; only an unspecified failure or command exit can
  // be attributed to an already requested interrupt.
  const hasExplicitCode = structured.hasExplicitCode || explicitText.hasExplicitCode || (evidence && displayReason.hasExplicitCode);
  if (interrupted && !hasExplicitCode && (kind === 'unknown' || kind === 'command_failed')) kind = 'cancelled';
  else if (kind === 'unknown' && exitCode !== undefined && exitCode !== 0) kind = 'command_failed';
  const errorCode = structured.errorCode ?? explicitText.errorCode ?? (evidence ? displayReason.errorCode : undefined);
  return {
    kind, exitCode, errorCode,
    severity: kind === 'unknown' || kind === 'timeout' ? 'error' as const : 'warning' as const,
  };
}

function toolFailurePrefix(content: string): ToolFailureKind {
  let prefix = content.slice(0, 256).trimStart().replace(/^Error:\s*/i, '');
  const mcp = prefix.match(/^MCP error (-?\d+):\s*/i);
  if (mcp) prefix = prefix.slice(mcp[0].length).trimStart().replace(/^Error:\s*/i, '');
  if (/^(CONVERSION_NOT_READY|CONVERSION_FAILED)\b/.test(prefix)) return 'conversion_unavailable';
  if (/^(?:Tool execution aborted|Operation (?:was )?aborted|Aborted|Cancelled|Canceled|ABORT_ERR|The approval request was withdrawn|Interrupted|READ_APPROVAL_STALE\b|The approved read is no longer available\b)\b/i.test(prefix)) return 'cancelled';
  if (/^(EDIT_MISMATCH\b|old_text not found\b|oldString not found\b)/i.test(prefix)) return 'edit_mismatch';
  if (/^(EDIT_AMBIGUOUS\b|old_text matched multiple times\b|oldString found multiple times\b|Found multiple matches\b)/i.test(prefix)) return 'edit_ambiguous';
  if (/^(FILE_CHANGED\b|EEXIST\b|target exists\b|(?:file )?already exists\b|You must read the file\b|File has been modified since\b)/i.test(prefix)) return 'version_conflict';
  if (/^(PATH_[A-Z_]+|PROJECT_PATH_OUTSIDE|PROJECT_SCOPE_MISMATCH|FOLDER_REQUIRED|FILE_PATH_REQUIRED|DERIVED_NOTE_HIDDEN|DERIVED_PATH_FORBIDDEN|SESSION_UNAVAILABLE|move_file currently supports moves within the same folder only|new_path must keep)\b/.test(prefix)) return 'path_rejected';
  if (/^(UNSUPPORTED_FORMAT|NOT_REGULAR_FILE|FILE_TOO_LARGE|INVALID_UTF8|BINARY_FILE|EISDIR\b|Cannot read binary file\b)/i.test(prefix)) return 'unsupported_file';
  if (/^(INVALID_(?:ARGUMENTS|TEXT_CONTENT|FILE_WRITE|SEARCH_TYPES|SEARCH_MODE)|SEMANTIC_SEARCH_RETIRED)\b/.test(prefix)) return 'invalid_arguments';
  if (/^(ENOENT\b|FILE_NOT_FOUND\b|FOLDER_NOT_FOUND\b|(?:file|directory) not found\b|not found\b|no such file or directory\b)/i.test(prefix)) return 'not_found';
  if (/^(EACCES\b|EPERM\b|READ_APPROVAL_REQUIRED\b|Reading this sensitive path requires approval\b|permission denied\b|access denied\b|permission rejected\b|(?:the )?user (?:rejected|denied|declined|doesn't want to proceed)\b|rejected by user\b|(?:tool call )?denied by (?:pre-tool )?hook\b|This workspace directory\b.*protected in StashBase\b|The reader declined this action\b|StashBase could not (?:review|identify) this action\b|This action does not belong to the StashBase chat\b|This action does not support that approval scope\b)/i.test(prefix)) return 'permission_denied';
  if (/^(invalid (?:arguments|parameters)\b|validation error\b|unknown tool:|`?query`? (?:is )?required\b|path required\b|must be a positive integer\b)/i.test(prefix)) return 'invalid_arguments';
  if (/^(ETIMEDOUT\b|ERR_TIMED_OUT\b|ERR_CONNECTION_TIMED_OUT\b|timeout\b|(?:operation|request|tool|command) timed out\b|timed out after\b|No one answered the approval request in time\b)/i.test(prefix)) return 'timeout';
  if (/^(Command failed\b|Command exited with\b|Process exited with\b|Exit code\s+\d+\b)/i.test(prefix)) return 'command_failed';
  if (mcp?.[1] === '-32602') return 'invalid_arguments';
  return 'unknown';
}
