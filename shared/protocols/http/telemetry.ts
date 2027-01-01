import { z } from 'zod';
import { rendererDeliverySchema } from '../telemetry-delivery';
import { agentAccessModeSchema } from '../websocket/agent-session';
import { accountLoginEntrySchema } from './account';
export { countDelivery, type RendererDelivery } from '../telemetry-delivery';

const runtime = z.enum(['stashbase', 'claude', 'codex', 'antigravity']);
const agentStopReasonSchema = z.enum(['session_closed', 'window_closed', 'scope_removed', 'app_shutdown',
  'spare_expired', 'spare_replaced', 'spare_discarded', 'startup_failed', 'configuration_changed', 'process_exit', 'interrupted']);
export type AgentStopReason = z.infer<typeof agentStopReasonSchema>;
export const processTerminationSchema = z.object({
  method: z.enum(['signals', 'taskkill']),
  escalated: z.boolean().optional(),
  taskkill_state: z.enum(['pending', 'finished', 'spawn_failed']).optional(),
  taskkill_exit_code: z.number().int().optional(),
  taskkill_signal: z.string().max(80).optional(),
  taskkill_error: diagnostic.optional(),
  taskkill_stderr: z.string().max(8000).optional(),
  fallback_attempted: z.boolean().optional(),
  fallback_sent: z.boolean().optional(),
  fallback_error: diagnostic.optional(),
}).strict();
export const agentTurnStageSchema = z.enum(['preparing', 'host_accepted', 'runtime_dispatched', 'model_request_started', 'response_started', 'waiting_permission', 'tool_running']);
const agentTurnReasonSchema = z.enum(['completed', 'runtime_error', 'user_cancelled', 'context_invalid', 'context_stale', 'skill_unavailable', 'disconnected', 'connection_lost', 'system_suspended', 'session_closed', 'scope_removed', 'app_shutdown', 'host_shutdown', 'app_update', 'host_restarted']);
const agentPermissionDecisionSchema = z.enum([
  'local_allow', 'policy_deny',
  'card_shown', 'card_allow', 'card_allow_session', 'card_switch_turbo', 'card_deny', 'card_cancelled', 'card_timeout',
  'review_allow', 'review_ask', 'review_timeout', 'review_failed',
]);
const agentPermissionReasonSchema = z.enum([
  'protected_dir', 'sensitive_read', 'outside_project', 'command', 'network', 'write', 'mcp_tool', 'unsupported_elicitation', 'other',
  'shell_destructive', 'shell_sensitive', 'shell_privilege', 'shell_network', 'shell_package', 'shell_protected_dir',
]);
const agentTurnFrictionKindSchema = z.enum([
  'turn_retry', 'model_fallback', 'native_read_redirect', 'unsupported_protocol_call', 'user_input_unsupported', 'steer_deferred',
]);
const scheduledTaskRunReasonSchema = z.enum([
  'missed_window', 'already_running', 'disabled', 'task_unavailable', 'missing_file',
  'runtime_not_ready', 'mcp_error', 'blocked_by_approval', 'start_timeout', 'run_timeout',
  'runtime_error', 'process_exit', 'user_stopped', 'empty_prompt', 'other',
]);
export type AgentTurnStage = z.infer<typeof agentTurnStageSchema>;
export const AGENT_TOOL_RESULT_LIMIT = 1000;
const agentToolCategorySchema = z.enum(['read', 'write', 'shell', 'search', 'agent', 'other']);
const agentToolOperationSchema = z.enum([
  'project_read', 'native_read', 'move', 'shell_location', 'shell_file_change', 'shell_package_change', 'shell_other',
]);
export const agentToolResultSchema = z.object({
  call_id: z.string().min(1).max(512), category: agentToolCategorySchema,
  operation: agentToolOperationSchema.optional(),
  outcome: z.enum(['success', 'failed']),
}).strict();
export type AgentToolResult = z.infer<typeof agentToolResultSchema>;
const toolCounts = z.object({
  success: z.number().int().min(0).max(AGENT_TOOL_RESULT_LIMIT),
  failed: z.number().int().min(0).max(AGENT_TOOL_RESULT_LIMIT),
}).strict();
/** Runtime tool outcomes, not file changes or proof that the user's goal was met.
 * Counts stop at the bounded call-ID limit instead of recounting forgotten IDs. */
export const agentToolSummarySchema = toolCounts.extend({
  by_category: z.object({ read: toolCounts.optional(), write: toolCounts.optional(),
    shell: toolCounts.optional(), search: toolCounts.optional(), agent: toolCounts.optional(), other: toolCounts.optional() }).strict(),
  by_operation: z.record(agentToolOperationSchema, toolCounts).optional(),
  limited: z.boolean(),
}).strict();

const preparedTextUnavailableReasonSchema = z.enum([
  'sync_in_flight',
  'conversion_in_flight',
  'eager_cap',
  'budget_evicted',
  'budget_cap',
  'disk_full',
  'stale',
  'failed',
  'cancelled',
  'untracked',
]);
export type PreparedTextUnavailableReason = z.infer<typeof preparedTextUnavailableReasonSchema>;

const preparationFailureKindSchema = z.enum([
  'empty_text',
  'too_large',
  'timeout',
  'encrypted',
  'disk_full',
  'env_unavailable',
  'extractor_error',
]);
export type PreparationFailureKind = z.infer<typeof preparationFailureKindSchema>;

const diagnosticPath = z.string().min(1).max(500);
const nonNegInt = z.number().int().nonnegative();
const formatCounts = z.object({ succeeded: nonNegInt, failed: nonNegInt }).strict();

const accountLoginMethodSchema = z.enum(['google', 'email']);
const accountLoginResultReasonSchema = z.enum(['user_cancelled', 'superseded', 'timeout']);
const agentSignInBrowserModeSchema = z.enum([
  'client_handoff',
  'launcher_script',
  'user_browser_env',
  'cli_default',
]);
const agentSignInUrlCaptureSchema = z.enum([
  'none',
  'complete',
  'truncated',
  'opaque',
  'invalid',
]);
const agentSignInSummarySchema = z.object({
  browser_mode: agentSignInBrowserModeSchema,
  url_capture: agentSignInUrlCaptureSchema,
  url_source: z.enum(['launcher', 'stdout', 'log']).optional(),
  url_capture_ms: z.number().nonnegative().optional(),
  launcher_error: z.boolean().optional(),
}).strict();
export type AgentSignInSummary = z.infer<typeof agentSignInSummarySchema>;

const agentSignInBrowserActionSchema = z.enum([
  'auto_open',
  'manual_open',
  'copy_link',
  'copy_command',
]);
const agentSignInBrowserOutcomeSchema = z.enum([
  'ok',
  'failed',
  'timeout',
  'unauthorized',
  'invalid_request',
  'unavailable',
]);

const outcome = z.enum(['success', 'failed', 'cancelled', 'blocked']);
const requestSize = {
  request_bytes: z.number().int().positive(),
  media_parts: z.number().int().nonnegative().optional(),
  media_encoded_bytes: z.number().int().nonnegative().optional(),
};
export { errorDiagnostic } from '../diagnostics';
export type { ErrorDiagnostic } from '../diagnostics';
import { diagnosticText, diagnosticSchema as diagnostic } from '../diagnostics';
/** Occurrences since this installation last reported the same diagnostic,
 * including this one. Absent from envelopes queued by older builds. */
const occurrences = z.number().int().min(1).max(1_000_000).optional();
export const NATIVE_PROCESS_EXIT_WINDOW_MS = 2_000;
const nativeProcessExitSchema = z.object({
  process: z.string().max(100),
  reason: z.string().max(500).optional(),
  message: z.string().max(200),
  exit_code: z.number().int().optional(),
  signal: z.string().max(80).optional(),
  offset_ms: z.number().int().min(0).max(NATIVE_PROCESS_EXIT_WINDOW_MS),
  window_id: z.string().uuid().optional(),
  host_instance_id: z.string().uuid().optional(),
  pid: z.number().int().positive().optional(),
  web_contents_id: z.number().int().positive().optional(),
}).strict();
const healthProbeResultSchema = z.enum(['ready', 'connection_refused', 'connect_timeout', 'response_timeout', 'transport_error', 'http_error', 'invalid_json', 'identity_mismatch', 'not_ready', 'cancelled']);
const serverStartStageSchema = z.enum(['network', 'arbitration', 'spawn', 'waiting_ready', 'ready']);
export const diagnosticContextSchema = z.object({
  operation_id: z.string().uuid().optional(),
  window_id: z.string().uuid().optional(), host_instance_id: z.string().uuid().optional(),
  app_session_id: z.string().uuid().optional(), pid: z.number().int().positive().optional(),
  web_contents_id: z.number().int().positive().optional(),
  socket_error_code: z.string().max(160).optional(), socket_error_errno: z.number().int().optional(),
  method: z.string().max(16).optional(), route: z.string().max(500).optional(),
  action: z.string().max(200).optional(), stage: z.string().max(100).optional(),
  model: z.string().max(200).optional(), runtime_version: z.string().max(100).optional(),
  permission_mode: agentAccessModeSchema.optional(),
  turn_id: z.string().uuid().optional(),
  call_id: z.string().uuid().optional(), call_attempt: z.number().int().positive().optional(),
  tool_call_id: z.string().max(512).optional(), tool_category: agentToolCategorySchema.optional(),
  tool_operation: agentToolOperationSchema.optional(),
  tool_failure_kind: z.enum(['not_found', 'permission_denied', 'invalid_arguments', 'timeout', 'path_rejected', 'edit_mismatch', 'edit_ambiguous', 'version_conflict', 'unsupported_file', 'conversion_unavailable', 'cancelled', 'command_failed', 'unknown']).optional(),
  close_code: z.number().int().min(0).max(65535).optional(), was_clean: z.boolean().optional(),
  close_initiator: z.enum(['client', 'server', 'unknown']).optional(),
  close_reason: z.enum(['client_close', 'socket_closed', 'socket_error', 'socket_replaced', 'system_suspended', 'process_exit', 'session_disposed', 'scope_removed', 'rpc_timeout']).optional(),
  process_start_id: z.string().uuid().optional(), process_generation: z.number().int().positive().optional(),
  pending_rpc_methods: z.array(z.string().max(100)).max(20).optional(),
  probe_count: z.number().int().nonnegative().optional(), probe_duration_ms: z.number().nonnegative().optional(),
  probe_result: healthProbeResultSchema.optional(),
  probe_results: z.record(healthProbeResultSchema, nonNegInt).optional(),
  probe_timeout_ms: nonNegInt.optional(), probe_max_timeout_ms: nonNegInt.optional(),
  probe_first_connected_ms: nonNegInt.optional(), probe_first_response_ms: nonNegInt.optional(),
  startup_stage_ms: z.record(serverStartStageSchema, nonNegInt).optional(),
  startup_host: z.object({
    listen_ms: nonNegInt.optional(), first_health_ms: nonNegInt.optional(), event_loop_delay_ms: nonNegInt.optional(),
  }).strict().optional(),
  probe_http_status: z.number().int().min(100).max(599).optional(),
  probe_mismatch: z.enum(['app', 'ok', 'protocolVersion', 'appRoot', 'resourcesPath', 'instanceId']).optional(),
  connection_id: z.string().uuid().optional(), native_session_id: z.string().max(512).optional(),
  attempt_id: z.string().uuid().optional(), retry_of: z.string().uuid().optional(),
  target_version: z.string().max(100).optional(), process: z.string().max(100).optional(),
  reason: z.string().max(500).optional(), elapsed_ms: z.number().nonnegative().optional(),
  file_count: z.number().int().nonnegative().optional(),
  total_bytes: z.number().int().nonnegative().optional(),
  max_file_bytes: z.number().int().nonnegative().optional(),
  zero_byte_files: z.number().int().nonnegative().optional(),
  file_extensions: z.array(z.string().max(32)).max(10).optional(),
  file_mime_types: z.array(z.string().max(100)).max(10).optional(),
  unreadable_files: z.number().int().nonnegative().optional(),
  unreadable_error: z.string().max(200).optional(),
  occurred_at: z.string().datetime().optional(), app_version: z.string().max(100).optional(),
  clock_skew_seconds: z.number().int().optional(),
  process_exits: z.array(nativeProcessExitSchema).min(2).max(50).optional(),
}).strict();
export type DiagnosticContext = z.infer<typeof diagnosticContextSchema>;
/** Bound known diagnostic strings before validation; unknown fields still fail. */
export function boundedDiagnosticContext(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const limits: Record<string, number> = { method: 16, route: 500, action: 200, stage: 100,
    socket_error_code: 160, model: 200, runtime_version: 100, tool_call_id: 512, native_session_id: 512, target_version: 100, process: 100, reason: 500, unreadable_error: 200, app_version: 100 };
  const listLimits: Record<string, { maxItems: number; maxLength: number }> = {
    pending_rpc_methods: { maxItems: 20, maxLength: 100 },
    file_extensions: { maxItems: 10, maxLength: 32 },
    file_mime_types: { maxItems: 10, maxLength: 100 },
  };
  const exitTextLimits: Record<string, number> = { process: 100, reason: 500, message: 200, signal: 80 };
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (typeof value === 'string' && limits[key]) return [key, diagnosticText(value, limits[key])];
    if (key === 'process_exits' && Array.isArray(value)) {
      return [key, value.slice(0, 50).map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return Object.fromEntries(Object.entries(item).map(([field, text]) =>
          [field, typeof text === 'string' && exitTextLimits[field] ? diagnosticText(text, exitTextLimits[field]) : text]));
      })];
    }
    const listLimit = listLimits[key];
    if (listLimit && Array.isArray(value)) {
      return [key, value.slice(0, listLimit.maxItems).map(item => typeof item === 'string' ? diagnosticText(item, listLimit.maxLength) : item)];
    }
    return [key, value];
  }));
}

const correlation = { request_id: z.string().uuid().optional(), context: diagnosticContextSchema.optional() };
const diagnosticFields = {
  source: z.enum(['server', 'renderer', 'agent', 'native']), operation: z.string().max(200),
  runtime: runtime.optional(), diagnostic, occurrences,
  turn_id: z.string().uuid().optional(), request_id: z.string().uuid().optional(),
  context: diagnosticContextSchema.optional(),
};
const serverStartFields = {
  app_session_id: z.string().uuid(), attempt_id: z.string().uuid(),
  stage: serverStartStageSchema, elapsed_ms: z.number().nonnegative(),
  context: diagnosticContextSchema.optional(),
};
const serverStartEventSchemas = [
  z.object({ event: z.literal('server_start_initiated'), ...serverStartFields }).strict(),
  z.object({ event: z.literal('server_start_success'), ...serverStartFields, reused: z.boolean() }).strict(),
  z.object({ event: z.literal('server_start_failed'), ...serverStartFields, diagnostic }).strict(),
] as const;
export const serverStartEventSchema = z.discriminatedUnion('event', serverStartEventSchemas);
export type ServerStartEvent = z.infer<typeof serverStartEventSchema>;
export interface ErrorContext {
  source: 'server' | 'renderer' | 'agent' | 'native';
  turn_id?: string | undefined;
  request_id?: string | undefined;
  context?: DiagnosticContext | undefined;
  operation: string;
  runtime?: z.infer<typeof runtime>;
}

const templateIdSchema = z.string().min(1).max(200).regex(/^[a-z0-9][a-z0-9-]*$/);
const entrySurfaceSchema = z.enum(['welcome', 'sidebar']);
const projectEntryActionSchema = z.enum(['open_folder', 'new_project']);
const projectEntryActionOutcomeSchema = z.enum(['started', 'cancelled']);
const templateInteractionActionSchema = z.enum([
  'browse_opened',
  'template_opened',
  'create_project_started',
  'create_project_cancelled',
  'add_to_project_started',
  'add_to_folder_started',
]);
const publishActionSurfaceSchema = z.enum(['titlebar', 'sidebar', 'dialog', 'settings']);
const publishUiActionSchema = z.enum([
  'dialog_opened',
  'copy_link',
  'open_browser',
  'open_manage',
  'sign_in_clicked',
]);
const publishResultActionSchema = z.enum(['preview', 'publish', 'update', 'unpublish', 'cancel']);
// Upstream business codes can contain arbitrary text. Never forward them verbatim.
export const publishErrorCodeSchema = z.enum([
  'auth', 'cancelled', 'empty-project', 'invalid-response', 'invalid-signed-url', 'invalid-upload',
  'link-expired', 'local-error', 'not-found', 'not-published', 'offline', 'preview-expired',
  'publish-disabled', 'publish-in-progress', 'scope-changed', 'service-unavailable', 'source-changed',
  'upload-failed', 'idempotency_conflict', 'invalid_request', 'publish_access_denied',
  'publish_blob_missing', 'publish_not_found', 'publish_precondition_failed', 'publish_quota_exceeded',
  'rate_limited', 'service_unavailable', 'unknown',
]).catch('unknown');
const cloudSyncActionSurfaceSchema = z.enum(['sidebar', 'recent_projects', 'titlebar', 'settings']);
const cloudSyncUiActionSchema = z.enum([
  'panel_opened',
  'setup_cancelled',
  'transfer_review_cancelled',
  'unpublish_cancelled',
  'history_opened',
  'restore_cancelled',
  'upgrade_clicked',
  'manage_clicked',
  'sign_in_clicked',
  'share_review_cancelled',
]);
const cloudSyncInitialModeSchema = z.enum(['publish', 'connect', 'share', 'resume', 'refresh']);
const cloudSyncActionTriggerSchema = z.enum(['quota', 'retrieve_only', 'auth', 'attention', 'normal']);
const cloudSyncOperationActionSchema = z.enum([
  'preview',
  'enable_create',
  'enable_connect',
  'transfer_review',
  'pause',
  'resume',
  'refresh',
  'disconnect',
  'approve_deletes',
  'recover',
  'recover_detached',
  'unpublish_review',
  'unpublish',
  'history',
  'restore',
  'set_agent_access',
  'agent_reference',
]);
const cloudSyncQuotaDimensionSchema = z.enum(['projects', 'files', 'bytes']);
export const cloudSyncErrorCodeSchema = z.enum([
  'acknowledgement-required', 'auth', 'auth_required', 'cancelled', 'download-checksum',
  'download-failed', 'invalid-download', 'invalid-request', 'invalid-response', 'link-expired',
  'local-error', 'offline', 'pause-required', 'preview-expired', 'publication-review-required',
  'rate_limited', 'retrieve-only', 'scope-changed', 'service_unavailable', 'share-disabled',
  'share_precondition_failed', 'sync_access_denied', 'sync_agent_access_denied', 'sync_conflict',
  'sync_path_conflict', 'sync_precondition_failed', 'sync_project_not_found', 'sync_quota_exceeded',
  'sync_reset_required', 'transfer_review_changed', 'transfer_review_required', 'unknown',
]).catch('unknown');
const cloudShareOperationActionSchema = z.enum(['review', 'enable', 'replace', 'copy', 'stop']);
export const cloudShareErrorCodeSchema = z.enum([
  'auth', 'cancelled', 'invalid-request', 'invalid-response', 'local-error', 'offline',
  'rate_limited', 'scope-changed', 'service_unavailable', 'share-disabled', 'share-pending',
  'share-pending-unavailable', 'share_media_preview_unavailable', 'share_precondition_failed',
  'share_scope_unsupported', 'unknown',
]).catch('unknown');
export const cloudSyncHealthReasonSchema = z.enum([
  'account-changed', 'auth', 'bulk-delete', 'case-collision', 'changing', 'commit-response',
  'conflict-copy', 'conflict-copy-changed', 'conflict-copy-missing', 'conflict-name',
  'dirty-editor', 'download-checksum', 'excluded-path', 'file-changed', 'interrupted-publication',
  'invalid-page', 'invalid-tombstone', 'local-error', 'local-review', 'nonportable-path',
  'old-apply', 'path-changed', 'path-collision', 'path-unavailable', 'placeholder',
  'project-unavailable', 'quota', 'recovery', 'recovery-bytes', 'reset', 'retrieve-only',
  'scan-incomplete', 'staging', 'throttled', 'trash-failed', 'unicode-collision', 'unknown',
]).catch('unknown');

/** Strict field allowlist. The Node collection owner additionally redacts every
 * diagnostic; schema validation alone is not a privacy boundary. */
export const telemetryEventSchema = z.discriminatedUnion('event', [
  ...serverStartEventSchemas,
  z.object({ event: z.literal('app_opened') }).strict(),
  z.object({ event: z.literal('app_active'), mode: z.enum(['welcome', 'documents', 'chat']) }).strict(),
  z.object({ event: z.literal('document_engaged'), activity: z.enum(['read', 'edit']),
    format: z.enum(['md', 'txt', 'json', 'csv', 'html', 'pdf', 'docx', 'pptx', 'image', 'audio', 'generic']) }).strict(),
  z.object({
    event: z.literal('project_entry_action'),
    surface: entrySurfaceSchema,
    action: projectEntryActionSchema,
    outcome: projectEntryActionOutcomeSchema,
  }).strict(),
  z.object({
    event: z.literal('template_interaction'),
    surface: entrySurfaceSchema,
    action: templateInteractionActionSchema,
    template_id: templateIdSchema.optional(),
  }).strict(),
  z.object({
    event: z.literal('project_publish_action'),
    surface: publishActionSurfaceSchema,
    action: publishUiActionSchema,
  }).strict(),
  z.object({
    event: z.literal('project_publish_result'),
    ...correlation,
    action: publishResultActionSchema,
    outcome,
    error_code: publishErrorCodeSchema.optional(),
    elapsed_ms: z.number().nonnegative().optional(),
    file_count: nonNegInt.optional(),
    upload_file_count: nonNegInt.optional(),
    total_bytes: nonNegInt.optional(),
    release_number: z.number().int().positive().optional(),
  }).strict(),
  z.object({
    event: z.literal('cloud_sync_action'),
    surface: cloudSyncActionSurfaceSchema,
    action: cloudSyncUiActionSchema,
    initial_mode: cloudSyncInitialModeSchema.optional(),
    trigger_reason: cloudSyncActionTriggerSchema.optional(),
  }).strict(),
  z.object({
    event: z.literal('cloud_sync_operation_result'),
    ...correlation,
    action: cloudSyncOperationActionSchema,
    outcome,
    error_code: cloudSyncErrorCodeSchema.optional(),
    elapsed_ms: z.number().nonnegative(),
    file_count: nonNegInt.optional(),
    skipped_count: nonNegInt.optional(),
    total_bytes: nonNegInt.optional(),
    exceeded: z.array(cloudSyncQuotaDimensionSchema).max(3).optional(),
    discard_pending: z.boolean().optional(),
    acknowledge_loss: z.boolean().optional(),
    history_scope: z.enum(['file', 'deleted']).optional(),
    restore_mode: z.enum(['overwrite', 'copy']).optional(),
    agent_access_enabled: z.boolean().optional(),
  }).strict(),
  z.object({
    event: z.literal('cloud_share_result'),
    ...correlation,
    action: cloudShareOperationActionSchema,
    outcome,
    error_code: cloudShareErrorCodeSchema.optional(),
    elapsed_ms: z.number().nonnegative(),
    scope_version: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    included_count: nonNegInt.optional(),
    excluded_count: nonNegInt.optional(),
    has_more: z.boolean().optional(),
  }).strict(),
  z.object({
    event: z.literal('cloud_sync_transfer'),
    phase: z.enum(['initial', 'delta', 'reset_bootstrap']),
    outcome: z.enum(['synced', 'needs_attention', 'offline', 'paused']),
    reason: cloudSyncHealthReasonSchema.optional(),
    elapsed_ms: z.number().nonnegative(),
    uploaded_files: nonNegInt,
    downloaded_files: nonNegInt,
    deleted_files: nonNegInt,
    uploaded_bytes: nonNegInt,
    downloaded_bytes: nonNegInt,
    conflict_copies: nonNegInt,
    skipped_files: nonNegInt,
    passes: z.number().int().positive(),
  }).strict(),
  z.object({
    event: z.literal('cloud_sync_health_changed'),
    transition: z.enum(['entered_degraded', 'reason_changed', 'recovered']),
    from_status: z.enum(['synced', 'syncing', 'offline', 'paused', 'needs-attention']),
    to_status: z.enum(['synced', 'offline', 'paused', 'needs-attention']),
    reason: cloudSyncHealthReasonSchema.optional(),
    exceeded: z.array(cloudSyncQuotaDimensionSchema).max(3).optional(),
    degraded_duration_ms: z.number().nonnegative().optional(),
  }).strict(),
  z.object({
    event: z.literal('account_sign_in_prompt'),
    entry: accountLoginEntrySchema,
    outcome: z.enum(['shown', 'skipped', 'dismissed']),
  }).strict(),
  z.object({
    event: z.literal('account_login_started'),
    method: accountLoginMethodSchema.optional(),
    entry: accountLoginEntrySchema.optional(),
  }).strict(),
  z.object({
    event: z.literal('account_login_result'),
    ...correlation,
    outcome,
    reason: accountLoginResultReasonSchema.optional(),
    method: accountLoginMethodSchema.optional(),
    entry: accountLoginEntrySchema.optional(),
  }).strict(),
  z.object({ event: z.literal('account_oauth_exchange_result'),
    request_id: z.string().uuid(), attempt: z.number().int().min(1).max(2),
    outcome: z.enum(['success', 'failed', 'cancelled']),
    elapsed_ms: z.number().int().nonnegative(), network_stage: z.enum(['relay', 'upstream', 'response']),
    diagnostic: diagnostic.optional(),
  }).strict(),
  z.object({ event: z.literal('account_signed_out') }).strict(),
  z.object({ event: z.literal('billing_checkout_result'), ...correlation, outcome: z.enum(['success', 'failed']) }).strict(),
  z.object({ event: z.literal('billing_portal_result'), ...correlation, outcome: z.enum(['success', 'failed']) }).strict(),
  z.object({ event: z.literal('subscription_observed'), plan: z.enum(['free', 'plus', 'pro', 'other']),
    paid: z.boolean(), cancel_at_period_end: z.boolean() }).strict(),
  z.object({ event: z.literal('template_download_completed'),
    template_id: templateIdSchema,
    operation_id: z.string().uuid(),
  }).strict(),
  z.object({ event: z.literal('project_entry_result'), ...correlation, outcome }).strict(),
  z.object({
    event: z.literal('project_folder_scope'),
    stage: z.enum(['inspect', 'dialog', 'loading']),
    warning_kind: z.enum(['broad_root', 'large_folder', 'slow_folder']).optional(),
    bucket_kind: z.enum(['personal_bucket']).optional(),
    outcome: z.enum([
      'clear', 'broad_root', 'large_folder', 'slow_folder', 'skipped_registered', 'failed_open',
      'shown', 'open_anyway', 'choose_another', 'choose_suggested', 'cancelled',
      'slow_notice_shown', 'switch_folder', 'listing_truncated',
    ]),
    elapsed_ms: z.number().nonnegative().optional(),
    ...correlation,
  }).strict(),
  z.object({
    event: z.literal('project_setup'),
    stage: z.enum(['offered', 'completed']),
    runtime,
    turn_id: z.string().uuid().optional(),
    had_claude_md: z.boolean().optional(),
    trigger: z.enum(['first_chat', 'later_chat']).optional(),
  }).strict(),
  z.object({ event: z.literal('agent_turn_started'), runtime, turn_id: z.string().uuid().optional(),
    source: z.enum(['renderer', 'host']).optional() }).strict(),
  z.object({
    event: z.literal('agent_turn_finished'), runtime, outcome: z.enum(['success', 'failed', 'cancelled', 'blocked', 'interrupted']), turn_id: z.string().uuid().optional(),
    duration: z.enum(['under_10s', '10s_to_60s', '1m_to_5m', 'over_5m']).optional(),
    reason: agentTurnReasonSchema.optional(),
    source: z.enum(['renderer', 'host', 'recovery']).optional(),
    last_stage: agentTurnStageSchema.optional(), sequence: z.number().int().nonnegative().optional(),
    started_at: z.string().datetime().optional(), last_observed_at: z.string().datetime().optional(),
    finished_at: z.string().datetime().optional(), recovered_at: z.string().datetime().optional(),
    tool_summary: agentToolSummarySchema.optional(),
    context: diagnosticContextSchema.optional(),
  }).strict(),
  z.object({ event: z.literal('agent_turn_stage'), runtime, turn_id: z.string().uuid(),
    stage: agentTurnStageSchema, sequence: z.number().int().nonnegative(),
    context: diagnosticContextSchema.optional(),
  }).strict(),
  z.object({
    event: z.literal('agent_permission_result'), runtime, turn_id: z.string().uuid(),
    permission_mode: agentAccessModeSchema,
    decision: agentPermissionDecisionSchema,
    reason: agentPermissionReasonSchema.optional(),
    tool_operation: agentToolOperationSchema.optional(),
  }).strict(),
  z.object({
    event: z.literal('agent_turn_friction'), runtime, turn_id: z.string().uuid().optional(),
    kind: agentTurnFrictionKindSchema,
    attempt: z.number().int().positive().optional(),
    reason: z.string().max(120).optional(),
    ...correlation,
  }).strict(),
  z.object({
    event: z.literal('scheduled_task_run_result'), runtime: runtime.optional(),
    trigger: z.enum(['schedule', 'manual']),
    outcome: z.enum(['completed', 'failed', 'stopped', 'missed']),
    reason: scheduledTaskRunReasonSchema.optional(),
    elapsed_ms: z.number().nonnegative().optional(),
    ...correlation,
  }).strict(),
  z.object({
    event: z.literal('agent_model_call'), runtime: z.literal('stashbase'), turn_id: z.string().uuid(),
    call_id: z.string().uuid(), attempt: z.number().int().positive(),
    purpose: z.enum(['response', 'permission_review']),
    elapsed_ms: z.number().nonnegative(), response_status: z.number().int().min(100).max(599).optional(),
    stream_ended: z.boolean(),
    input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
    cached_tokens: z.number().int().nonnegative().optional(),
    cache_write_tokens: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({
    event: z.literal('agent_request_size_refused'), runtime: z.literal('stashbase'), turn_id: z.string().uuid(),
    via: z.enum(['local_upload_limit', 'gateway']), ...requestSize,
  }).strict(),
  z.object({
    event: z.literal('agent_connection_reattached'), runtime, turn_id: z.string().uuid().optional(),
    previous_connection_id: z.string().uuid(), connection_id: z.string().uuid(),
    replayed_frames: z.number().int().nonnegative(),
  }).strict(),
  z.object({ event: z.literal('document_write_result'), ...correlation, outcome: z.enum(['success', 'failed', 'conflict']), changed: z.boolean().optional() }).strict(),
  z.object({ event: z.literal('project_file_operation'), ...correlation,
    turn_id: z.string().uuid().optional(),
    operation: z.enum(['read', 'write', 'edit', 'list', 'search', 'move', 'delete']), origin: z.enum(['agent', 'mcp', 'http']),
    runtime: runtime.optional(), outcome: z.enum(['success', 'failed', 'conflict']),
    changed: z.boolean().optional(),
  }).strict(),
  z.object({
    event: z.literal('project_folder_inventory'),
    trigger: z.enum(['folder_open', 'focus_sync', 'manual_sync', 'auto_continue', 'rename_rediscover']),
    folder_path: diagnosticPath,
    wave_id: z.string().uuid().optional(),
    total_visible_files: nonNegInt,
    searchable_files: nonNegInt,
    by_format: z.object({
      direct_text: nonNegInt,
      delimited: nonNegInt,
      spreadsheet: nonNegInt,
      pdf: nonNegInt,
      docx: nonNegInt,
      pptx: nonNegInt.optional(),
      image: nonNegInt,
      audio_video: nonNegInt,
      other_text: nonNegInt,
      other_binary: nonNegInt,
    }).strict(),
    excluded_dirs_skipped: nonNegInt,
    sample_excluded_dirs: z.array(diagnosticPath).max(5).optional(),
    special_skipped: z.object({
      symlink: nonNegInt,
      cloud_placeholder: nonNegInt,
      unreadable_dir: nonNegInt,
    }).strict(),
    convertible_total: nonNegInt,
    ready_count: nonNegInt,
    queued_now: nonNegInt,
    already_in_flight: nonNegInt,
    failed_count: nonNegInt,
    cancelled_count: nonNegInt,
    skipped_eager_cap: nonNegInt,
    skipped_budget_cap: nonNegInt,
    active_evicted_count: nonNegInt,
    inactive_evicted_count: nonNegInt,
    inventory_ms: z.number().nonnegative(),
    cleanup_ms: z.number().nonnegative(),
    discovery_ms: z.number().nonnegative(),
    total_ms: z.number().nonnegative(),
    folder_derived_bytes: nonNegInt,
    total_derived_bytes: nonNegInt,
    derived_disk_free_bytes: nonNegInt.optional(),
    on_demand: z.boolean().optional(),
  }).strict(),
  z.object({
    event: z.literal('preparation_wave_finished'),
    wave_id: z.string().uuid().optional(),
    folder_path: diagnosticPath,
    trigger: z.enum(['folder_open', 'sync', 'upload', 'on_demand', 'reprocess', 'auto_continue']),
    outcome: z.enum(['completed', 'paused_large_queue', 'paused_cache_budget', 'paused_disk_full', 'interrupted']),
    batches_run: z.number().int().positive(),
    files_attempted: nonNegInt,
    files_succeeded: nonNegInt,
    files_failed: nonNegInt,
    files_cancelled: nonNegInt,
    by_format: z.object({
      pdf: formatCounts.optional(),
      docx: formatCounts.optional(),
      image: formatCounts.optional(),
    }).strict(),
    failed_by_kind: z.record(preparationFailureKindSchema, nonNegInt).optional(),
    source_bytes_total: nonNegInt,
    extracted_bytes_total: nonNegInt,
    folder_derived_bytes_after: nonNegInt,
    total_derived_bytes_after: nonNegInt,
    derived_disk_free_bytes: nonNegInt.optional(),
    evicted_inactive_count: nonNegInt,
    evicted_active_count: nonNegInt,
    wall_ms: z.number().nonnegative(),
    work_ms: z.number().nonnegative(),
    max_file_ms: z.number().nonnegative(),
    extractor_prepare_ms: z.number().nonnegative().optional(),
    slowest_file_path: diagnosticPath.optional(),
    sample_failed_paths: z.array(z.object({
      path: diagnosticPath,
      kind: preparationFailureKindSchema,
    }).strict()).max(5).optional(),
    remaining_unprepared: nonNegInt,
  }).strict(),
  z.object({
    event: z.literal('project_search_observed'),
    ...correlation,
    turn_id: z.string().uuid().optional(),
    origin: z.enum(['agent', 'mcp', 'ui', 'http']),
    runtime: runtime.optional(),
    folder_path: diagnosticPath,
    path_prefix: diagnosticPath.optional(),
    elapsed_ms: z.number().nonnegative(),
    scanned_files: nonNegInt,
    matched_files: nonNegInt,
    total_matches: nonNegInt,
    file_name_matches: nonNegInt,
    truncated: z.boolean(),
    truncated_by: z.enum(['max_bytes', 'max_documents', 'max_matches', 'max_file_bytes', 'unreadable_dir', 'timeout']).optional(),
    skipped_unprepared_total: nonNegInt,
    skipped_by_reason: z.record(preparedTextUnavailableReasonSchema, nonNegInt).optional(),
    skipped_other: z.object({
      too_large: nonNegInt.optional(),
      decode_error: nonNegInt.optional(),
      empty_file: nonNegInt.optional(),
      unsupported_files: nonNegInt.optional(),
    }).strict().optional(),
    sample_skipped_paths: z.array(z.object({
      path: diagnosticPath,
      reason: preparedTextUnavailableReasonSchema,
    }).strict()).max(5).optional(),
  }).strict(),
  z.object({
    event: z.literal('prepared_text_unavailable'),
    ...correlation,
    turn_id: z.string().uuid().optional(),
    surface: z.enum(['project_read', 'agent_context', 'native_redirect']),
    format: z.enum(['pdf', 'docx']),
    reason: preparedTextUnavailableReasonSchema,
    failure_kind: preparationFailureKindSchema.optional(),
    origin: z.enum(['agent', 'mcp', 'http', 'scheduled', 'ui']),
    runtime: runtime.optional(),
    folder_path: diagnosticPath,
    file_path: diagnosticPath,
    enqueued_on_demand: z.boolean(),
  }).strict(),
  z.object({
    event: z.literal('preparation_user_action'),
    ...correlation,
    action: z.enum(['reprocess', 'continue_large_queue', 'defer_large_queue']),
    folder_path: diagnosticPath,
    file_path: diagnosticPath.optional(),
    format: z.enum(['pdf', 'docx']).optional(),
    previous_state: z.enum(['failed', 'cancelled', 'unready', 'ready']).optional(),
    remaining_count: nonNegInt.optional(),
  }).strict(),
  z.object({ event: z.literal('agent_setup_result'), runtime,
    stage: z.enum(['prepare', 'login', 'update', 'connect']), outcome,
    ...correlation,
    failure_stage: z.enum(['discovery', 'installation', 'authentication', 'mcp']).optional(),
    sign_in: agentSignInSummarySchema.optional(),
    diagnostic: diagnostic.optional(),
  }).strict(),
  z.object({
    event: z.literal('agent_sign_in_browser'),
    runtime,
    attempt_id: z.string().uuid().optional(),
    action: agentSignInBrowserActionSchema,
    outcome: agentSignInBrowserOutcomeSchema.optional(),
    elapsed_ms: z.number().nonnegative().optional(),
    window_blurred: z.boolean().optional(),
    ...correlation,
  }).strict(),
  z.object({ event: z.literal('agent_connection_closed'), runtime, turn_id: z.string().uuid().optional(), ...correlation }).strict(),
  z.object({ event: z.literal('agent_runtime_start_result'), runtime, turn_id: z.string().uuid().optional(),
    purpose: z.enum(['history', 'chat', 'prewarm']), outcome: z.enum(['success', 'failed', 'cancelled']),
    stage: z.enum(['prepare', 'spawn', 'waiting_ready', 'ready', 'cleanup']),
    attempt_id: z.string().uuid(), retry_of: z.string().uuid().optional(),
    elapsed_ms: z.number().nonnegative(), first_output_ms: z.number().nonnegative().optional(),
    timings: z.object({
      prepare_ms: z.number().nonnegative().optional(), spawn_ms: z.number().nonnegative().optional(),
      ready_wait_ms: z.number().nonnegative().optional(), cleanup_ms: z.number().nonnegative().optional(),
    }).strict().optional(),
    diagnostic: diagnostic.optional(), ...correlation,
  }).strict(),
  z.object({ event: z.literal('agent_runtime_stop_result'), runtime,
    purpose: z.enum(['history', 'chat', 'prewarm', 'models']), reason: agentStopReasonSchema,
    attempt_id: z.string().uuid(), outcome: z.enum(['success', 'timeout', 'closed_after_timeout']),
    elapsed_ms: z.number().nonnegative(), deadline_ms: z.number().positive(),
    exit_observed: z.boolean(), pipes_closed: z.boolean(), process_tree_alive: z.boolean().optional(),
    exit_code: z.number().int().optional(), signal: z.string().max(80).optional(),
    termination: processTerminationSchema.optional(), diagnostic: diagnostic.optional(), ...correlation,
  }).strict(),
  z.object({ event: z.literal('agent_setup_stage'), runtime, attempt_id: z.string().uuid(), stage: z.enum(['discovery', 'installation', 'authentication', 'mcp']), outcome: z.enum(['started', 'success']), ...correlation }).strict(),
  z.object({ event: z.literal('application_error'), ...diagnosticFields }).strict(),
  z.object({ event: z.literal('application_warning'), ...diagnosticFields }).strict(),
  z.object({ event: z.literal('native_lifecycle'), operation: z.string().max(200), diagnostic, context: diagnosticContextSchema }).strict(),
  // A closed HTTP response does not establish failure: it may be a deliberate
  // cancellation. Keep transport observations outside user failure counts.
  z.object({ event: z.literal('http_request_lifecycle'), request_id: z.string().uuid(),
    state: z.enum(['pending', 'finished', 'closed']), elapsed_ms: z.number().nonnegative(),
    headers_sent: z.boolean(), http_status: z.number().int().min(100).max(599).optional(),
    context: diagnosticContextSchema,
  }).strict(),
]);
export type TelemetryEvent = z.infer<typeof telemetryEventSchema>;
/** Authentication, billing and persisted writes are host facts. Renderers
 * cannot manufacture identity links or account/conversion outcomes. */
export const rendererTelemetryEventSchema = telemetryEventSchema.refine((value) =>
  (['app_opened', 'app_active', 'document_engaged', 'project_entry_action', 'template_interaction', 'project_publish_action', 'cloud_sync_action', 'agent_turn_started', 'agent_turn_finished', 'account_sign_in_prompt', 'agent_sign_in_browser'].includes(value.event)
    || (value.event === 'project_folder_scope' && (value.stage === 'dialog' || value.stage === 'loading')))
  && (value.event !== 'template_interaction'
    || (value.action === 'browse_opened' ? value.template_id === undefined : value.template_id !== undefined))
  && !('tool_summary' in value && value.tool_summary !== undefined)
  && (!('source' in value) || value.source === undefined || value.source === 'renderer'));
export const rendererTelemetryRequestSchema = z.object({
  id: z.string().uuid(), timestamp: z.string().datetime(), event: rendererTelemetryEventSchema,
  delivery: rendererDeliverySchema.optional(),
}).strict();
export type RendererTelemetryRequest = z.infer<typeof rendererTelemetryRequestSchema>;
export const telemetryReceiptSchema = z.object({
  status: z.enum(['accepted', 'duplicate', 'disabled', 'retry', 'discarded']),
  reset_delivery: z.boolean().optional(),
}).strict();
export type TelemetryReceiptStatus = z.infer<typeof telemetryReceiptSchema>['status'];
export const telemetryPreferencesSchema = z.object({
  enabled: z.boolean(), available: z.boolean(),
}).strip();
export const telemetryPreferencesRequestSchema = z.object({
  enabled: z.boolean(),
}).strict();
export const telemetryFailureSchema = z.object({ error: z.string() }).passthrough();
