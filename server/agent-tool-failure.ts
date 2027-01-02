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
  'ETIMEDOUT', 'ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT', 'TIMEOUT', 'EEXIST', 'FILE_EXISTS', 'FILE_CHANGED',
  'ATTACHMENT_CHANGED', 'EDIT_MISMATCH', 'EDIT_AMBIGUOUS', 'CONVERSION_NOT_READY', 'CONVERSION_FAILED',
  'PATH_REQUIRED', 'PATH_INVALID_CHARACTERS', 'PATH_INVALID_SEGMENT', 'PATH_NOT_ABSOLUTE',
  'PROJECT_PATH_OUTSIDE', 'PROJECT_SCOPE_MISMATCH', 'FOLDER_REQUIRED', 'FILE_PATH_REQUIRED',
  'DERIVED_NOTE_HIDDEN', 'DERIVED_PATH_FORBIDDEN', 'SESSION_UNAVAILABLE',
  'UNSUPPORTED_FORMAT', 'NOT_REGULAR_FILE', 'FILE_TOO_LARGE', 'INVALID_UTF8', 'BINARY_FILE', 'EISDIR',
  'INVALID_ARGUMENTS', 'INVALID_TEXT_CONTENT', 'INVALID_FILE_WRITE', 'INVALID_SEARCH_TYPES', 'INVALID_SEARCH_MODE',
  'QUERY_TOO_LONG', 'SEMANTIC_SEARCH_RETIRED', 'CANCELLED', 'CANCELED', 'ABORTED', 'ABORT_ERR',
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
  const messageReason = typeof message === 'string' ? failureContent(message) : { kind: 'unknown' as const };
  let kind = codeKind !== 'unknown' ? codeKind : messageReason.kind;
  let resolvedCode = (errorCode && !/^-\d{5}$/.test(errorCode))
    ? errorCode
    : (messageReason.errorCode ?? errorCode);
  let hasExplicitCode = typeof rawCode === 'string' || typeof rawCode === 'number' || messageReason.hasExplicitCode === true;
  if (kind === 'unknown' && root.isError === true && Array.isArray(root.content)) {
    const parts: string[] = [];
    for (const item of root.content) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const text = (item as Record<string, unknown>).text;
      if (typeof text === 'string' && text.trim()) parts.push(text);
    }
    if (parts.length > 0) {
      const contentReason = failureContent(parts.join('\n'));
      kind = contentReason.kind;
      resolvedCode ??= contentReason.errorCode;
      hasExplicitCode ||= contentReason.hasExplicitCode === true;
    }
  }
  return { kind, errorCode: resolvedCode, hasExplicitCode };
}

const EMBEDDED_STASHBASE_CODE = /\b(CONVERSION_NOT_READY|CONVERSION_FAILED|EDIT_MISMATCH|EDIT_AMBIGUOUS|FILE_CHANGED|FILE_EXISTS|ATTACHMENT_CHANGED|PATH_[A-Z_]+|PROJECT_PATH_OUTSIDE|PROJECT_SCOPE_MISMATCH|FOLDER_REQUIRED|FILE_PATH_REQUIRED|DERIVED_NOTE_HIDDEN|DERIVED_PATH_FORBIDDEN|SESSION_UNAVAILABLE|UNSUPPORTED_FORMAT|NOT_REGULAR_FILE|FILE_TOO_LARGE|INVALID_UTF8|BINARY_FILE|INVALID_ARGUMENTS|INVALID_TEXT_CONTENT|INVALID_FILE_WRITE|INVALID_SEARCH_TYPES|INVALID_SEARCH_MODE|QUERY_TOO_LONG|SEMANTIC_SEARCH_RETIRED|FILE_NOT_FOUND|FOLDER_NOT_FOUND|READ_APPROVAL_REQUIRED|READ_APPROVAL_STALE):/;

const EMBEDDED_EDIT_DIAGNOSTIC = /:\s*(old_text not found\b|oldString not found\b|empty old_text only matches an empty file\b|old_text matched multiple times\b|oldString found multiple times\b|Could not find (?:the exact text|edits\[\d+\]) in |Found \d+ occurrences of (?:the text|edits\[\d+\]) in )/i;

function unwrapToolFailurePrefix(content: string): { prefix: string; mcpCode?: string } {
  let prefix = content.slice(0, 256).trimStart();
  let mcpCode: string | undefined;
  for (let i = 0; i < 4; i += 1) {
    const before = prefix;
    prefix = prefix.replace(/^Error:\s*/i, '');
    const mcp = prefix.match(/^MCP error (-?\d+):\s*/i);
    if (mcp) {
      mcpCode ??= mcp[1];
      prefix = prefix.slice(mcp[0].length).trimStart();
    }
    prefix = prefix
      .replace(/^(?:Error|Failed)\s+(?:calling|invoking|executing|running)\s+(?:MCP\s+)?(?:tool|function)(?:\s+["'`]?[\w.:/-]{1,120}["'`]?)?\s*:\s*/i, '')
      .replace(/^(?:MCP\s+)?(?:tool|function)\s+(?:call\s+)?(?:["'`][^"'`\n]{1,120}["'`]\s+|[\w.:/-]{1,120}\s+)?(?:failed|error)(?:\s*:\s*|\s+-\s+)/i, '')
      .replace(/^rpc error:\s*(?:code\s*=\s*\w+\s+)?desc\s*=\s*/i, '')
      .replace(/^Could not edit file:\s*[^\n]{1,200}?\.\s+/i, '');
    if (prefix === before) break;
  }
  return { prefix, mcpCode };
}

/** Inspect only explicit error envelopes or the leading failure text. */
function failureContent(content: string): FailureReason {
  if (content.trimStart().startsWith('{') && content.length <= 16_384) {
    try {
      const reason = errorEnvelope(JSON.parse(content));
      if (reason.kind !== 'unknown' || reason.hasExplicitCode) return reason;
    } catch { /* Malformed result text stays unrecognized. */ }
  }
  const { prefix, mcpCode } = unwrapToolFailurePrefix(content);
  const head = content.slice(0, 256);
  const leadingCode = safeErrorCode(prefix.match(/^([A-Z][A-Z0-9_]+|-\d{5})\b/)?.[1]);
  const embeddedCode = safeErrorCode(head.match(EMBEDDED_STASHBASE_CODE)?.[1]);
  const errorCode = leadingCode ?? embeddedCode ?? safeErrorCode(mcpCode);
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

function classifyFailurePrefix(prefix: string, mcpCode?: string): ToolFailureKind {
  if (/^(CONVERSION_NOT_READY|CONVERSION_FAILED)\b/.test(prefix)) return 'conversion_unavailable';
  if (/^(?:Tool execution aborted|Operation (?:was )?aborted|Aborted|Cancelled|Canceled|ABORT_ERR|The approval request was withdrawn|Interrupted|The chat turn is no longer active\b|READ_APPROVAL_STALE\b|The approved read is no longer available\b|Command was terminated by signal or canceled\b)\b/i.test(prefix)) return 'cancelled';
  if (/^(EDIT_MISMATCH\b|old_text not found\b|oldString not found\b|empty old_text only matches an empty file\b|Could not find (?:the exact text|edits\[\d+\]) in |No changes made to |Replacement range is outside the base content\b|Cannot preserve unchanged lines because the base content\b)/i.test(prefix)) return 'edit_mismatch';
  if (/^(EDIT_AMBIGUOUS\b|old_text matched multiple times\b|oldString found multiple times\b|Found multiple matches\b|Found \d+ occurrences of (?:the text|edits\[\d+\]) in )/i.test(prefix)) return 'edit_ambiguous';
  if (/^(FILE_CHANGED\b|FILE_EXISTS\b|ATTACHMENT_CHANGED\b|EEXIST\b|target exists\b|(?:file )?already exists\b|You must read the file\b|File has been modified since\b|The file path changed (?:after|while waiting for) approval\b|This chat attachment has changed\b)/i.test(prefix)) return 'version_conflict';
  if (/^(PATH_[A-Z_]+|PROJECT_PATH_OUTSIDE|PROJECT_SCOPE_MISMATCH|FOLDER_REQUIRED|FILE_PATH_REQUIRED|DERIVED_NOTE_HIDDEN|DERIVED_PATH_FORBIDDEN|SESSION_UNAVAILABLE|This path is maintained by StashBase\b|move_file currently supports moves within the same folder only|new_path must keep)\b/.test(prefix)) return 'path_rejected';
  if (/^(UNSUPPORTED_FORMAT|NOT_REGULAR_FILE|FILE_TOO_LARGE|INVALID_UTF8|BINARY_FILE|EISDIR\b|Cannot read binary file\b|edit_file cannot edit (?:derived|read-only)\b|The (?:PDF|image) is larger than the Agent[’']s \d+ MiB attachment limit\b|[^\n]{1,180} has \d+ pages, which exceeds the Agent[’']s \d+-page PDF limit\b|Cannot load [^\n]{1,180} directly: (?:active raw images and PDFs|the active conversation already holds))/i.test(prefix)) return 'unsupported_file';
  if (/^(INVALID_(?:ARGUMENTS|TEXT_CONTENT|FILE_WRITE|SEARCH_TYPES|SEARCH_MODE)|QUERY_TOO_LONG|SEMANTIC_SEARCH_RETIRED)\b/.test(prefix)) return 'invalid_arguments';
  if (/^(ENOENT\b|FILE_NOT_FOUND\b|FOLDER_NOT_FOUND\b|(?:file|directory) not found\b|(?:file|directory|path) does not exist\b|not found\b|no such file or directory\b)/i.test(prefix)) return 'not_found';
  if (/^(EACCES\b|EPERM\b|READ_APPROVAL_REQUIRED\b|Reading this sensitive path requires approval\b|permission denied\b|access denied\b|permission rejected\b|permission check failed\b|(?:the )?user (?:rejected|denied|declined|doesn't want to proceed)\b|rejected by user\b|(?:tool call )?denied by (?:pre-tool )?hook\b|This workspace directory\b.*protected in StashBase\b|The reader declined this action\b|This action was not approved\b|The action was refused\b|StashBase could not (?:review|identify) this action\b|This action does not belong to the StashBase chat\b|This action does not support that approval scope\b)/i.test(prefix)) return 'permission_denied';
  if (/^(invalid (?:arguments|parameters)\b|validation error\b|validation failed for tool\b|unknown tool:|tool ["'][^"'\n]{1,120}["'] not found\b|`?query`? (?:is )?required\b|path required\b|must be a positive integer\b|Edit tool input is invalid\b|(?:edits\[\d+\]\.)?oldText must not be empty in |edits\[\d+\] and edits\[\d+\] overlap in )/i.test(prefix)) return 'invalid_arguments';
  if (/^(ETIMEDOUT\b|ERR_TIMED_OUT\b|ERR_CONNECTION_TIMED_OUT\b|timeout\b|(?:operation|request|tool|command) timed out\b|timed out after\b|No one answered the approval request in time\b)/i.test(prefix)) return 'timeout';
  if (/^(Command failed\b|Command exited with\b|Process exited with\b|Exit code\s+\d+\b)/i.test(prefix)) return 'command_failed';
  if (mcpCode === '-32602') return 'invalid_arguments';
  return 'unknown';
}

function toolFailurePrefix(content: string): ToolFailureKind {
  const { prefix, mcpCode } = unwrapToolFailurePrefix(content);
  const direct = classifyFailurePrefix(prefix, mcpCode);
  if (direct !== 'unknown') return direct;
  // Upstream runtimes (such as Antigravity ACP) may prepend a custom wrapper
  // ahead of an MCP error or StashBase error code; check within the leading
  // 256 characters only so document body text cannot misclassify a failure.
  const head = content.slice(0, 256);
  const embeddedMcp = head.match(/MCP error (-?\d+):\s*/i);
  if (embeddedMcp && embeddedMcp.index !== undefined) {
    const tail = unwrapToolFailurePrefix(head.slice(embeddedMcp.index + embeddedMcp[0].length));
    const kind = classifyFailurePrefix(tail.prefix, embeddedMcp[1]);
    if (kind !== 'unknown') return kind;
  }
  const embeddedCode = head.match(EMBEDDED_STASHBASE_CODE);
  if (embeddedCode && embeddedCode.index !== undefined) {
    const kind = classifyFailurePrefix(head.slice(embeddedCode.index));
    if (kind !== 'unknown') return kind;
  }
  const embeddedEdit = head.match(EMBEDDED_EDIT_DIAGNOSTIC);
  if (embeddedEdit?.[1]) {
    const kind = classifyFailurePrefix(embeddedEdit[1]);
    if (kind !== 'unknown') return kind;
  }
  return 'unknown';
}
