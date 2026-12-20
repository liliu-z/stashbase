import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { randomUUID } from 'node:crypto';
import { diagnosticScope } from './diagnostic-context.ts';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { errorDiagnostic } from './error-diagnostics.ts';
import { powerLifecycle } from './power-lifecycle.ts';
import { telemetry } from './telemetry.ts';
import { setLogErrorReporter } from './log.ts';
import { diagnosticText } from '../shared/protocols/diagnostics.ts';
import { AGENT_TOOL_RESULT_LIMIT, type ErrorContext, type AgentTurnStage, type AgentToolResult, type TelemetryEvent } from '../shared/protocols/http/telemetry.ts';
import { agentClientEventSchema, type AgentServerEvent } from '../shared/protocols/websocket/agent-session.ts';
import { HTTP_REQUEST_ID_HEADER, httpDiagnosticRoute, validHttpRequestId } from '../shared/protocols/http/request-diagnostics.ts';
import { shellOperation } from './default-agent-permissions.ts';

/** One fixed feature name, never a dynamic route, query, body, or file path. */
const FEATURES = new Set(['account', 'agents', 'agent', 'project', 'upload', 'asset', 'appearance', 'attach',
  'copy-location', 'external-files', 'file-preview', 'file-table', 'files', 'folders', 'templates', 'github',
  'index-status', 'interactive-notes', 'mcp', 'preparation', 'projects', 'prompt-shortcuts', 'reveal', 'search',
  'speech', 'sync', 'terminal', 'keyword-search', 'local-components', 'turn-changes', 'updates',
  'workspace-preferences', 'scheduled-tasks']);

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_ABORTED', 'ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED',
  'ERR_NETWORK_IO_SUSPENDED', 'ERR_NAME_NOT_RESOLVED', 'ERR_ADDRESS_UNREACHABLE',
  'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED', 'NETWORK_ERROR',
]);

function isAccountNetworkFailure(operation: string, error: unknown): boolean {
  if (operation !== 'http.account') return false;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && TRANSIENT_NETWORK_CODES.has(candidate.code)) return true;
    if (candidate.name === 'TimeoutError') return true;
    current = candidate.cause;
  }
  return false;
}

/** A refused request (4xx) is an expected outcome such as a save conflict or a
 * missing file; only a server failure (5xx) is an application error, except
 * client-side connectivity/proxy timeouts on account polling. */
function captureHttp(service: typeof telemetry, status: number, error: unknown, operation: string): void {
  if (status >= 500 && !isAccountNetworkFailure(operation, error)) service.captureError(error, { source: 'server', operation });
  else service.captureWarning(error, { source: 'server', operation });
}

export function httpErrorReporting(service = telemetry, options: { slowRequestMs?: number } = {}): RequestHandler {
  // At most one pending observation and one terminal observation per tracked
  // request. Telemetry also applies its shared observation admission budget.
  let observedRequests = 0;
  return (req, res, next) => {
    const asset = /^\/(asset)\//.exec(req.path)?.[1];
    const feature = asset ?? req.path.split('/')[2] ?? '';
    if ((!asset && !req.path.startsWith('/api/')) || feature === 'telemetry' || feature === 'log') { next(); return; }
    const turnId = req.header('x-stashbase-agent-turn-id');
    const suppliedId = req.header(HTTP_REQUEST_ID_HEADER);
    const scope = { request_id: validHttpRequestId(suppliedId) ? suppliedId : randomUUID(),
      ...(turnId && validTurnId(turnId) ? { turn_id: turnId } : {}),
      context: { method: req.method, route: httpDiagnosticRoute(req.path) } };
    res.setHeader('x-request-id', scope.request_id);
    const route = () => typeof req.route?.path === 'string' ? req.route.path : httpDiagnosticRoute(req.path);
    // Only our correlated JSON clients opt into latency observations. Assets,
    // external clients and event streams have different lifetime contracts.
    if (!asset && validHttpRequestId(suppliedId) && req.header('accept')?.includes('application/json')
      && observedRequests < 100) {
      observedRequests += 1;
      const startedAt = performance.now();
      const capture = service.httpRequestObserver();
      let pending = false;
      let settled = false;
      const jsonResponse = () => !res.getHeader('content-type')
        || String(res.getHeader('content-type')).toLowerCase().includes('application/json');
      const observe = (state: 'pending' | 'finished' | 'closed') => capture({
        event: 'http_request_lifecycle', request_id: scope.request_id, state,
        elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)), headers_sent: res.headersSent,
        ...(res.headersSent ? { http_status: res.statusCode } : {}),
        context: { ...scope.context, route: route(),
          ...(validHttpRequestId(process.env.STASHBASE_SERVER_INSTANCE_ID)
            ? { host_instance_id: process.env.STASHBASE_SERVER_INSTANCE_ID } : {}) },
      });
      const timer = setTimeout(() => {
        if (!settled && jsonResponse()) { pending = true; observe('pending'); }
      }, options.slowRequestMs ?? 10_000);
      timer.unref();
      const settle = (state: 'finished' | 'closed') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        observedRequests -= 1;
        // A close may be a deliberate cancellation. Record what happened,
        // never infer a failed operation or retry a request from this signal.
        if (jsonResponse() && (pending || state === 'closed')) observe(state);
      };
      res.once('finish', () => settle('finished'));
      res.once('close', () => settle(res.writableFinished ? 'finished' : 'closed'));
    }
    // Asset/HEAD/stream handlers can finish without JSON; preserve their body
    // and status while recording the same bounded operation/status once.
    res.once('finish', () => {
      scope.context.route = route();
      if (res.statusCode >= 400 && !res.locals?.diagnosticReported) {
        diagnosticScope.run(scope, () => captureHttp(service, res.statusCode, { message: 'HTTP request failed', status: res.statusCode },
          `http.${FEATURES.has(feature) ? feature : 'other'}`));
      }
    });
    const json = res.json;
    res.json = function (body: unknown) {
      if (res.statusCode >= 400 && !res.locals?.diagnosticReported) {
        res.locals.diagnosticReported = true;
        scope.context.route = route();
        const value = body && typeof body === 'object' ? body as Record<string, unknown> : {};
        captureHttp(service, res.statusCode, {
          message: typeof value.error === 'string' ? value.error : 'HTTP request failed',
          code: value.code ?? res.locals?.diagnosticError?.code, status: res.statusCode,
          ...(res.locals?.diagnosticError instanceof Error ? {
            stack: res.locals.diagnosticError.stack,
            cause: res.locals.diagnosticError,
          } : {}),
        }, `http.${FEATURES.has(feature) ? feature : 'other'}`);
      }
      return json.call(this, body);
    };
    diagnosticScope.run(scope, next);
  };
}

export const unhandledHttpError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  const rawStatus = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
  const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  captureHttp(telemetry, status, error, 'http.unhandled');
  if (res.headersSent) { _next(error); return; }
  res.locals.diagnosticReported = true;
  res.status(status)
    .json({ error: error instanceof Error ? error.message : 'The request failed.' });
};

/** Installation has its own terminal event. Runtime events carry only their
 * error sentence; tool inputs, outputs, prompts, and replies never enter here. */
const validTurnId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
type ObservedTool = Pick<AgentToolResult, 'category' | 'operation'>;
const agentStates = new WeakMap<object, { runtime?: NonNullable<ErrorContext['runtime']>; interrupted: boolean; closing: boolean; finished?: boolean; lastError?: string; stage?: AgentTurnStage; tools?: Map<string, ObservedTool>; completedTools?: Set<string> }>();
const agentCaptures = new WeakMap<object, ReturnType<typeof telemetry.scoped>>();
const agentProcessSnapshots = new WeakMap<object, () => NonNullable<ErrorContext['context']>>();
const agentDiagnostics = new WeakMap<object, Omit<ErrorContext, 'source' | 'operation' | 'runtime'>>();
const detachedAgentSockets = new WeakMap<object, NonNullable<ErrorContext['context']>>();
export function agentWriteDiagnosticContext(connection: object): { turn_id?: string; runtime_version?: string } {
  const context = agentDiagnostics.get(connection);
  return { ...(context?.turn_id ? { turn_id: context.turn_id } : {}),
    ...(context?.context?.runtime_version ? { runtime_version: context.context.runtime_version } : {}) };
}
/** Installed before runtime listeners; connection identity exists even if setup fails. */
export function attachAgentDiagnostics(connection: AgentRuntimeSocket, runtime: NonNullable<ErrorContext['runtime']>, connectionId?: string, windowId?: string): void {
  agentDiagnostics.set(connection, { context: { connection_id: connectionId && validTurnId(connectionId) ? connectionId : randomUUID(),
    ...(windowId && validTurnId(windowId) ? { window_id: windowId } : {}),
    ...(process.env.STASHBASE_SERVER_INSTANCE_ID && validTurnId(process.env.STASHBASE_SERVER_INSTANCE_ID)
      ? { host_instance_id: process.env.STASHBASE_SERVER_INSTANCE_ID } : {}) } });
  agentStates.set(connection, { runtime, interrupted: false, closing: false });
  agentCaptures.set(connection, telemetry.scoped());
  connection.on('message', (raw) => {
    try {
      const event = agentClientEventSchema.parse(JSON.parse(raw.toString()));
      const state = agentStates.get(connection)!;
      if (event.t === 'interrupt') state.interrupted = true;
      if (event.t === 'close') {
        state.closing = true;
        updateAgentDiagnosticContext(connection, { close_initiator: 'client', close_reason: 'client_close' });
      }
    } catch { /* Runtime validation owns invalid commands. */ }
  });
  connection.once('error', (error: NodeJS.ErrnoException) => updateAgentDiagnosticContext(connection, {
    close_initiator: 'unknown', close_reason: 'socket_error',
    ...(typeof error.code === 'string' ? { socket_error_code: error.code.slice(0, 160) } : {}),
    ...(Number.isSafeInteger(error.errno) ? { socket_error_errno: error.errno } : {}),
  }));
  connection.once('close', (code) => {
    updateAgentDiagnosticContext(connection, agentProcessSnapshots.get(connection)?.() ?? {});
    const details = agentDiagnostics.get(connection);
    const state = agentStates.get(connection);
    const intentional = state?.closing === true;
    const detached = detachedAgentSockets.get(connection);
    const suspended = !intentional && (
      detached?.close_reason === 'system_suspended'
      || ((!detached || detached.close_code === 1006 || code === 1006) && powerLifecycle.isSuspendWindow())
    );
    const closedContext = { ...details?.context, ...(typeof code === 'number' ? { close_code: code } : {}),
      close_initiator: details?.context?.close_initiator ?? 'unknown' as const,
      close_reason: details?.context?.close_reason ?? 'socket_closed' as const,
      ...(!intentional ? detached : undefined),
      ...(suspended ? { close_reason: 'system_suspended' as const } : undefined) };
    if (!detached) agentCaptures.get(connection)?.({ event: 'agent_connection_closed', runtime, ...details, context: closedContext });
    if (details?.turn_id && !state?.finished) {
      if (!intentional && !suspended) agentCaptures.get(connection)?.({ event: 'application_error', source: 'agent', runtime,
        operation: 'connection', ...details, context: closedContext,
        diagnostic: { message: 'Agent WebSocket closed during an active turn', code: 'AGENT_CONNECTION_LOST' } });
      telemetry.observeTurn(details.turn_id, {
        outcome: intentional ? 'cancelled' : 'interrupted',
        reason: intentional ? 'session_closed' : suspended ? 'system_suspended' : 'connection_lost',
      });
    }
    agentProcessSnapshots.delete(connection);
    agentDiagnostics.delete(connection);
    agentCaptures.delete(connection);
    agentStates.delete(connection);
    detachedAgentSockets.delete(connection);
  });
}

/** Transport loss is observable immediately; the logical turn can still finish. */
export function observeAgentSocketDrop(connection: AgentRuntimeSocket, code?: number, error?: NodeJS.ErrnoException): void {
  const details = agentDiagnostics.get(connection);
  const runtime = agentStates.get(connection)?.runtime;
  const suspended = code !== undefined && powerLifecycle.isSuspendWindow();
  const drop: NonNullable<ErrorContext['context']> = { ...(code === undefined ? { close_initiator: 'server', close_reason: 'socket_replaced' } as const : {
    close_code: code, close_initiator: 'unknown', close_reason: suspended ? 'system_suspended' : error ? 'socket_error' : 'socket_closed',
  } as const),
    ...(typeof error?.code === 'string' ? { socket_error_code: error.code.slice(0, 160) } : {}),
    ...(typeof error?.errno === 'number' && Number.isSafeInteger(error.errno) ? { socket_error_errno: error.errno } : {}) };
  detachedAgentSockets.set(connection, drop);
  if (runtime) agentCaptures.get(connection)?.({ event: 'agent_connection_closed', runtime, ...details,
    context: { ...details?.context, ...agentProcessSnapshots.get(connection)?.(), ...drop } });
}

export function agentSocketReattached(connection: AgentRuntimeSocket, connectionId: string | undefined, frames: number): void {
  detachedAgentSockets.delete(connection);
  const details = agentDiagnostics.get(connection);
  const previous = details?.context?.connection_id;
  const runtime = agentStates.get(connection)?.runtime;
  const next = connectionId && validTurnId(connectionId) ? connectionId : randomUUID();
  updateAgentDiagnosticContext(connection, { connection_id: next });
  if (previous && runtime) agentCaptures.get(connection)?.({
    event: 'agent_connection_reattached', runtime, turn_id: details?.turn_id,
    previous_connection_id: previous, connection_id: next, replayed_frames: frames,
  });
}

/** Read pending method names at socket closure, before the runtime disposes RPCs. */
export function setAgentProcessSnapshot(connection: object, snapshot: () => NonNullable<ErrorContext['context']>): void {
  agentProcessSnapshots.set(connection, snapshot);
}

/** Process generation and closure evidence enrich the existing socket identity. */
export function updateAgentDiagnosticContext(connection: object, context: NonNullable<ErrorContext['context']>): void {
  const details = agentDiagnostics.get(connection);
  if (details) details.context = { ...details.context, ...context };
}

export function markAgentDiagnosticClosing(connection: object, reason: NonNullable<ErrorContext['context']>['close_reason']): void {
  const state = agentStates.get(connection);
  const details = agentDiagnostics.get(connection);
  // Runtime disposal also follows socket errors. Cleanup cannot turn that
  // observed transport failure into an intentional cancellation.
  if (details?.context?.close_reason === 'socket_error') return;
  if (state) state.closing = true;
  if (!details?.context?.close_reason) updateAgentDiagnosticContext(connection, { close_initiator: 'server', close_reason: reason });
}

export function agentDiagnosticStage(connection: object, stage: AgentTurnStage): void {
  const state = agentStates.get(connection);
  if (state?.stage === stage) return;
  if (state) state.stage = stage;
  const details = agentDiagnostics.get(connection);
  if (details) details.context = { ...details.context, stage };
  telemetry.observeTurn(details?.turn_id, { stage, ...(stage === 'host_accepted' && state?.runtime ? { runtime: state.runtime } : {}),
    ...(details?.context ? { context: details.context } : {}) });
}

export function beginAgentDiagnosticTurn(connection: object, turnId: string | undefined, context: NonNullable<ErrorContext['context']> = {}): void {
  agentCaptures.set(connection, telemetry.scoped());
  agentStates.set(connection, { runtime: agentStates.get(connection)?.runtime, interrupted: false, closing: false });
  const previous = agentDiagnostics.get(connection);
  agentDiagnostics.set(connection, {
    ...(turnId && validTurnId(turnId) ? { turn_id: turnId } : {}),
    context: { ...previous?.context, connection_id: previous?.context?.connection_id ?? randomUUID(), ...context },
  });
  agentDiagnosticStage(connection, 'host_accepted');
}

/** Only recognize an error prefix; never retain arbitrary tool output or paths. */
function toolFailureKind(content: string): NonNullable<NonNullable<ErrorContext['context']>['tool_failure_kind']> {
  // Codex MCP failures stringify a structured error. Inspect only its explicit
  // code/message, not result/content blocks that may contain source documents.
  if (content.trimStart().startsWith('{') && content.length <= 16_384) {
    try {
      const value = JSON.parse(content);
      const error = value?.error && typeof value.error === 'object' ? value.error : value;
      if (error && typeof error === 'object' && !Array.isArray(error)) {
        for (const field of ['code', 'message']) {
          if (typeof error[field] !== 'string') continue;
          const kind = toolFailurePrefix(error[field]);
          if (kind !== 'unknown') return kind;
        }
      }
    } catch { /* Unrecognized tool output retains the unknown category. */ }
  }
  return toolFailurePrefix(content);
}

const EXPECTED_TOOL_FAILURE_KINDS = new Set<NonNullable<NonNullable<ErrorContext['context']>['tool_failure_kind']>>([
  'permission_denied', 'cancelled', 'not_found', 'edit_mismatch', 'edit_ambiguous', 'version_conflict',
  'path_rejected', 'unsupported_file', 'conversion_unavailable', 'invalid_arguments', 'command_failed',
]);

const EXPECTED_TURN_FAILURE_KINDS = new Set([
  'allowance-exhausted', 'quota', 'access-restricted', 'auth-expired',
  'runtime-outdated', 'app-outdated', 'model-changed', 'context-too-large', 'rate-limit',
]);

function isNativeReadRedirect(content: string): boolean {
  const prefix = content.slice(0, 256).trimStart().replace(/^Error:\s*/i, '');
  return /^StashBase has (?:worksheet tables|extracted Markdown) ready for this\b/i.test(prefix);
}

function isExpectedSteerDeferral(message: string | undefined): boolean {
  if (!message) return false;
  return /^(?:The StashBase Agent queues follow-up prompts\.|(?:Claude|Codex) did not read this before the turn ended\.|Claude is not running a turn that can take this\.|Codex is not ready to steer this turn\.)$/i.test(message.trim());
}

function isExpectedTurnGuardMessage(message: string): boolean {
  return /^(?:That skill is no longer available\b|(?:Codex|Antigravity) is (?:not ready yet|already working on a turn)\.$)/i.test(message.trim());
}

function toolFailurePrefix(content: string): NonNullable<NonNullable<ErrorContext['context']>['tool_failure_kind']> {
  let prefix = content.slice(0, 256).trimStart().replace(/^Error:\s*/i, '');
  const mcp = prefix.match(/^MCP error (-?\d+):\s*/i);
  if (mcp) prefix = prefix.slice(mcp[0].length).trimStart().replace(/^Error:\s*/i, '');
  if (/^(CONVERSION_NOT_READY|CONVERSION_FAILED)\b/.test(prefix)) return 'conversion_unavailable';
  if (/^(?:Tool execution aborted|Operation (?:was )?aborted|Aborted|Cancelled|The approval request was withdrawn|Interrupted|READ_APPROVAL_STALE\b|The approved read is no longer available\b)\b/i.test(prefix)) return 'cancelled';
  if (/^(EDIT_MISMATCH\b|old_text not found\b|oldString not found\b)/i.test(prefix)) return 'edit_mismatch';
  if (/^(EDIT_AMBIGUOUS\b|old_text matched multiple times\b|oldString found multiple times\b|Found multiple matches\b)/i.test(prefix)) return 'edit_ambiguous';
  if (/^(FILE_CHANGED\b|EEXIST\b|target exists\b|(?:file )?already exists\b|You must read the file\b|File has been modified since\b)/i.test(prefix)) return 'version_conflict';
  if (/^(PATH_[A-Z_]+|PROJECT_PATH_OUTSIDE|PROJECT_SCOPE_MISMATCH|FOLDER_REQUIRED|FILE_PATH_REQUIRED|DERIVED_NOTE_HIDDEN|DERIVED_PATH_FORBIDDEN|SESSION_UNAVAILABLE|move_file currently supports moves within the same folder only|new_path must keep)\b/.test(prefix)) return 'path_rejected';
  if (/^(UNSUPPORTED_FORMAT|NOT_REGULAR_FILE|FILE_TOO_LARGE|INVALID_UTF8|BINARY_FILE|EISDIR\b|Cannot read binary file\b)/i.test(prefix)) return 'unsupported_file';
  if (/^(INVALID_(?:ARGUMENTS|TEXT_CONTENT|FILE_WRITE|SEARCH_TYPES|SEARCH_MODE)|SEMANTIC_SEARCH_RETIRED)\b/.test(prefix)) return 'invalid_arguments';
  if (/^(ENOENT\b|FILE_NOT_FOUND\b|FOLDER_NOT_FOUND\b|(?:file|directory) not found\b|not found\b|no such file or directory\b)/i.test(prefix)) return 'not_found';
  if (/^(EACCES\b|EPERM\b|READ_APPROVAL_REQUIRED\b|Reading this sensitive path requires approval\b|permission denied\b|access denied\b|permission rejected\b|(?:the )?user (?:rejected|denied|declined|doesn't want to proceed)\b|rejected by user\b|(?:tool call )?denied by (?:pre-tool )?hook\b|This workspace directory\b.*protected in StashBase\b|The reader declined this action\b|StashBase could not (?:review|identify) this action\b|This action does not belong to the StashBase chat\b|This action does not support that approval scope\b)/i.test(prefix)) return 'permission_denied';
  if (/^(invalid (?:arguments|parameters)\b|validation error\b|unknown tool:|`?query`? (?:is )?required\b|path required\b|must be a positive integer\b)/i.test(prefix)) return 'invalid_arguments';
  if (/^(ETIMEDOUT\b|timeout\b|(?:operation|request|tool|command) timed out\b|timed out after\b|No one answered the approval request in time\b)/i.test(prefix)) return 'timeout';
  if (/^(Command failed\b|Command exited with\b|Process exited with\b|Exit code\s+\d+\b)/i.test(prefix)) return 'command_failed';
  if (mcp?.[1] === '-32602') return 'invalid_arguments';
  return 'unknown';
}

/** Native adapters expose both MCP names and display names. Classify only the
 * name for the original workload categories. */
function toolCategory(raw: string): AgentToolResult['category'] {
  const name = raw.replace(/^mcp__.+?__|^stashbase_/i, '').replace(/^.*:/, '');
  return /^(read|read_file|view_file|view_file_outline)$/i.test(name) ? 'read'
    : /^(write|edit|patch|apply_patch|multiedit|multi_edit|write_file|edit_file|file change|write_to_file|replace_file_content|multi_replace_file_content)$/i.test(name) ? 'write'
    : /^(bash|powershell|shell|run_command|command_status)$/i.test(name) ? 'shell'
    : /^(grep|glob|list|search|search_project|semantic_search|keyword_search|web[ _]?search|web[ _]?fetch|grep_search|find_by_name|list_dir|search_web|read_url_content)$/i.test(name) ? 'search'
    : /^(task|agent|spawn_agent)$/i.test(name) ? 'agent' : 'other';
}

export function agentToolOperation(raw: string, input: Record<string, unknown>): ObservedTool['operation'] {
  const name = raw.replace(/^.*:/, '');
  if (/(?:^|:)(?:mcp__stashbase__|stashbase[:_])read_file$/i.test(raw)) return 'project_read';
  if (/(?:^|:)(?:mcp__stashbase__|stashbase[:_])move_file$/i.test(raw)) return 'move';
  if (/^(?:read|read_file|view_file)$/i.test(name)) return 'native_read';
  if (toolCategory(name) === 'shell') {
    const command = typeof input.command === 'string'
      ? input.command
      : typeof input.CommandLine === 'string'
        ? input.CommandLine
        : typeof input.commandLine === 'string'
          ? input.commandLine
          : undefined;
    return shellOperation(command);
  }
  return undefined;
}

type AgentPermissionObservation = Extract<TelemetryEvent, { event: 'agent_permission_result' }>;
export function observeAgentPermission(connection: object, fields: Pick<AgentPermissionObservation,
  'decision' | 'permission_mode' | 'reason' | 'tool_operation'> & { runtime?: AgentPermissionObservation['runtime'] }): void {
  const turnId = agentDiagnostics.get(connection)?.turn_id;
  const runtime = fields.runtime ?? agentStates.get(connection)?.runtime ?? 'stashbase';
  if (turnId) agentCaptures.get(connection)?.({
    event: 'agent_permission_result', runtime, turn_id: turnId,
    permission_mode: fields.permission_mode,
    decision: fields.decision,
    ...(fields.reason ? { reason: fields.reason } : {}),
    ...(fields.tool_operation ? { tool_operation: fields.tool_operation } : {}),
  });
}

type AgentFrictionObservation = Extract<TelemetryEvent, { event: 'agent_turn_friction' }>;
export function observeAgentFriction(connection: object | undefined, fields: Pick<AgentFrictionObservation,
  'kind' | 'attempt' | 'reason'> & { runtime?: AgentFrictionObservation['runtime'] }): void {
  const details = connection ? agentDiagnostics.get(connection) : undefined;
  const runtime = fields.runtime ?? (connection ? agentStates.get(connection)?.runtime : undefined) ?? 'stashbase';
  const reason = fields.reason ? diagnosticText(fields.reason, 120) : undefined;
  const payload: AgentFrictionObservation = {
    event: 'agent_turn_friction', runtime,
    ...(details?.turn_id ? { turn_id: details.turn_id } : {}),
    kind: fields.kind,
    ...(fields.attempt ? { attempt: fields.attempt } : {}),
    ...(reason ? { reason } : {}),
    ...(details?.context ? { context: details.context } : {}),
  };
  const scoped = connection ? agentCaptures.get(connection) : undefined;
  if (scoped) scoped(payload);
  else telemetry.capture(payload);
}

export function reportAgentRuntimeError(runtime: NonNullable<ErrorContext['runtime']>, event: AgentServerEvent, connection?: object, cause?: unknown): void {
  if (connection && !agentDiagnostics.has(connection)) beginAgentDiagnosticTurn(connection, undefined);
  const context = connection ? agentDiagnostics.get(connection) ?? {} : {};
  const state = connection ? agentStates.get(connection) : undefined;
  if (connection) {
    if (event.t === 'tool' && !state?.completedTools?.has(event.id)) {
      agentDiagnosticStage(connection, 'tool_running');
      if (state) {
        state.tools ??= new Map();
        if (!state.tools.has(event.id) && state.tools.size >= AGENT_TOOL_RESULT_LIMIT) state.tools.delete(state.tools.keys().next().value!);
        state.tools.set(event.id, { category: toolCategory(event.name), operation: agentToolOperation(event.name, event.input) });
      }
    }
    if (event.t === 'permission') agentDiagnosticStage(connection, 'waiting_permission');
    if (event.t === 'text' || event.t === 'thinking') agentDiagnosticStage(connection, 'response_started');
  }
  const captureDiagnostic = (level: 'error' | 'warning', error: unknown, details: ErrorContext) => {
    const scoped = connection ? agentCaptures.get(connection) : undefined;
    if (scoped) {
      if (level === 'warning') scoped({ event: 'application_warning', ...details, diagnostic: errorDiagnostic(error) });
      else scoped({ event: 'application_error', ...details, diagnostic: errorDiagnostic(error) });
    } else if (level === 'warning') telemetry.captureWarning(error, details);
    else telemetry.captureError(error, details);
  };
  const duplicateToolResult = event.t === 'tool-result' && state?.completedTools?.has(event.id);
  const tool = event.t === 'tool-result' ? state?.tools?.get(event.id) : undefined;
  const nativeRedirect = event.t === 'tool-result' && event.isError && !duplicateToolResult && isNativeReadRedirect(event.content);
  if (event.t === 'tool-result' && !duplicateToolResult) {
    if (!nativeRedirect) {
      telemetry.observeTurn(context.turn_id, { tool_result: {
        call_id: event.id, category: tool?.category ?? 'other', operation: tool?.operation, outcome: event.isError ? 'failed' : 'success',
      } });
    }
    if (state && event.id && event.id.length <= 512) {
      state.completedTools ??= new Set();
      if (state.completedTools.size >= AGENT_TOOL_RESULT_LIMIT) state.completedTools.delete(state.completedTools.values().next().value!);
      state.completedTools.add(event.id);
    }
  }
  if ((event.t === 'error' || event.t === 'exit') && 'message' in event && event.message) {
    // A runtime error can be immediately followed by an exit carrying that
    // same explanation for the UI. The first report owns its original cause.
    if (event.t !== 'exit' || state?.lastError !== event.message) {
      const failureKind = 'failure' in event ? event.failure?.kind : undefined;
      const expected = (failureKind !== undefined && EXPECTED_TURN_FAILURE_KINDS.has(failureKind))
        || isExpectedTurnGuardMessage(event.message);
      captureDiagnostic(expected ? 'warning' : 'error', { message: event.message, ...(cause ? { cause } : {}),
        ...(failureKind ? { code: failureKind } : {}),
      }, { ...context, source: 'agent', operation: event.t === 'exit' ? 'connection' : 'runtime', runtime });
    }
  } else if (nativeRedirect) {
    observeAgentFriction(connection, { runtime, kind: 'native_read_redirect' });
  } else if (event.t === 'tool-result' && event.isError && !duplicateToolResult) {
    // Tool output can contain source text. Export only fixed categories, never the matched text.
    const kind = toolFailureKind(event.content);
    captureDiagnostic(EXPECTED_TOOL_FAILURE_KINDS.has(kind) ? 'warning' : 'error',
      { message: 'Agent tool call failed', code: 'AGENT_TOOL_FAILED' }, { ...context,
        context: { ...context.context, tool_call_id: event.id, tool_category: tool?.category ?? 'other', tool_operation: tool?.operation,
          tool_failure_kind: kind },
        source: 'agent', operation: 'tool', runtime });
  } else if (event.t === 'skills' && event.state === 'failed') {
    captureDiagnostic('error', event.error ?? 'Could not load agent skills', { ...context, source: 'agent', operation: 'skills', runtime });
  } else if (event.t === 'steer-result' && !event.ok) {
    if (isExpectedSteerDeferral(event.message)) {
      observeAgentFriction(connection, { runtime, kind: 'steer_deferred' });
    } else {
      captureDiagnostic('error', event.message ?? 'Could not steer agent', { ...context, source: 'agent', operation: 'steer', runtime });
    }
  } else if (event.t === 'turn-status' && event.state === 'retrying') {
    observeAgentFriction(connection, {
      runtime, kind: 'turn_retry',
      ...(event.attempt ? { attempt: event.attempt } : {}),
      ...(event.message ? { reason: event.message } : {}),
    });
  } else if (event.t === 'models' && event.fallback) {
    observeAgentFriction(connection, { runtime, kind: 'model_fallback', reason: event.fallback });
  }
  if (state) state.lastError = event.t === 'error' ? event.message : undefined;
  if (event.t === 'tool-result') state?.tools?.delete(event.id);
  if (context.turn_id && (event.t === 'turn-end' || event.t === 'error' || event.t === 'exit')) {
    const cancelled = state?.interrupted || (event.t === 'exit' && 'reason' in event);
    const failed = event.t === 'error' || (event.t === 'turn-end' && event.isError) || (event.t === 'exit' && 'message' in event && Boolean(event.message));
    if (state) state.finished = true;
    telemetry.observeTurn(context.turn_id, {
      outcome: cancelled ? 'cancelled' : failed ? 'failed' : event.t === 'turn-end' ? 'success' : 'interrupted',
      reason: state?.interrupted ? 'user_cancelled' : event.t === 'exit' && 'reason' in event ? 'scope_removed'
        : failed ? 'runtime_error' : event.t === 'turn-end' ? 'completed' : 'connection_lost',
    });
    if (connection && (event.t === 'turn-end' || event.t === 'exit')) agentDiagnostics.set(connection, { context: context.context });
  }

}

export function installHostErrorReporting(service = telemetry): void {
  setLogErrorReporter((scope, args, level) => {
    if (scope === 'renderer') return; // Already collected by the renderer error sink.
    // Objects may be entire provider payloads. Keep Error values and sentences only.
    // A logged Error is classified alone: the surrounding sentence is a local
    // log template and must not decide the reported cause.
    const error = args.find((value) => value instanceof Error);
    const messages = args.filter((value): value is string => typeof value === 'string');
    const context = { source: 'server', operation: `background.${scope}`, context: { action: messages.join(' ').slice(0, 200) } } as const;
    if (level === 'warn') service.captureWarning(error ?? messages.join('\n'), context);
    else service.captureError(error ?? messages.join('\n'), context);
  });
  // Monitoring does not swallow an uncaught exception or change Node's exit policy.
  process.on('uncaughtExceptionMonitor', (error) => service.captureError(error, { source: 'server', operation: 'uncaught' }));
}
