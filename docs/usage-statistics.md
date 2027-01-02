# Usage statistics

Packaged desktop builds and source runs (including `pnpm dev` and `pnpm start`)
send product activity and detailed error diagnostics to
PostHog by default. Successful template copies also send anonymous completion
reports to StashBase's download counter (see [Template download counts](#template-download-counts)).
**Settings → General → Privacy → Share usage statistics** controls all three. All features remain available when collection is off. Automated
tests, explicitly suppressed runs and builds without a destination do not send. Website activity is outside
this desktop collection.

## Identity and sign-in

The desktop creates a random installation ID and a separate anonymous ID. Neither
comes from hardware. Both survive launches. When you sign in, the host links the
current anonymous history to your stable StashBase account ID. Signing in to that
account on another installation links its activity to the same person, while the
installation property keeps their origins distinguishable. Identity linking uses the account ID, not profile email, name or avatar.
Diagnostic prose can include names or paths mentioned by a failing operation;
known credential patterns are filtered.

Signing out or changing accounts creates a new anonymous identity. An installation
is a property, never an alias used to merge all accounts on that computer.
Anonymous activity is attributed to the next verified sign-in in that anonymous
period; this is an attribution convention, not proof that a shared computer had
only one human operator. Unidentified installations cannot be reliably combined
into a person. Reinstalling or clearing application settings can create a new
installation identity.

## Events and interpretation

Schema version 11 carries an event UUID, occurrence time, app version, distribution, OS,
installation ID, anonymous ID, installation first-observed time, and, when signed
in, the account ID. Active work also establishes a session ID shared across
windows; 30 minutes without reported activity starts another session. The first
observed time means entry into this measurement, not a proven download/install
date. Older builds do not supply the same activity or identity evidence.

`app_distribution` is `source` for source runs and `packaged` for packaged builds.
It describes the process where the event originated, not the person: source use
can be real writing or development. Filter or break down reports by this property
to compare the two. Offline replay, recovered turns and native diagnostics retain
their original distribution. Events predating this property remain unclassified
in provider history; absence is not evidence of source use.

| Event | Meaning | Additional fields |
|---|---|---|
| `server_start_initiated` | Main starts a shared server-readiness attempt, before the workspace exists | `app_session_id`, `attempt_id`, `stage`, `elapsed_ms` |
| `server_start_success` | The expected server passes health, before creating the workspace window | Same IDs, `elapsed_ms`, `stage: ready`, `reused`, available `context.host_instance_id`, stage, probe and host timings |
| `server_start_failed` | Network initialization, port arbitration, spawn or readiness fails | Same IDs, `elapsed_ms`, last `stage`, redacted `diagnostic.message`/cause, stage timings and available probe `context` |
| `app_opened` | Workspace mounts, once per host lifetime | None |
| `app_active` | Trusted pointer, keyboard or wheel input in a visible, focused app window | `mode`: welcome / documents / chat |
| `document_engaged` | Interaction inside the active document surface, or an actual editor change | `activity`: read / edit; allowlisted `format` |
| `project_entry_action` | Reader initiates or cancels Open existing folder or New project from Welcome or the sidebar | `surface`: welcome / sidebar; `action`: `open_folder` / `new_project`; `outcome`: `started` / `cancelled`; no folder paths or project names |
| `template_interaction` | Reader browses Templates, opens a template card, starts creating/adding a template, or cancels template project creation | `surface`: welcome / sidebar; `action`: `browse_opened` / `template_opened` / `create_project_started` / `create_project_cancelled` / `add_to_project_started` / `add_to_folder_started`; allowlisted public catalog `template_id` on all actions except `browse_opened`; no local paths or project names |
| `project_publish_action` | Reader opens the Publish dialog or triggers a Publish link/navigation control from the titlebar, sidebar, dialog, or Settings | `surface`: `titlebar` / `sidebar` / `dialog` / `settings`; `action`: `dialog_opened` / `copy_link` / `open_browser` / `open_manage` / `sign_in_clicked`; no folder paths, titles, slugs, or URLs |
| `project_publish_result` | Host Publish operation (`preview`, `publish`, `update`, `unpublish`, or `cancel`) settles | `action`, `outcome` (`success` / `failed` / `cancelled` / `blocked`), optional allowlisted `error_code` (unrecognized codes map to `unknown`), `elapsed_ms`, `file_count`, `upload_file_count`, `total_bytes`, and `release_number`; no folder paths, titles, slugs, or URLs |
| `cloud_sync_action` | Reader opens Cloud Sync settings, cancels a Sync/Share/restore/unpublish review, opens history, or clicks Manage/Upgrade/Sign in | `surface`: `sidebar` / `recent_projects` / `titlebar` / `settings`; bounded `action`; optional `initial_mode` and `trigger_reason`; no folder paths, project names, or URLs |
| `cloud_sync_operation_result` | Host Cloud Sync user operation (`preview`, `enable_create`, `enable_connect`, `transfer_review`, `pause`, `resume`, `refresh`, `disconnect`, `approve_deletes`, `recover`, `recover_detached`, `unpublish_review`, `unpublish`, `history`, `restore`, `set_agent_access`, `agent_reference`) settles | `action`, `outcome` (`success` / `failed` / `cancelled` / `blocked`), optional allowlisted `error_code` (unrecognized codes map to `unknown`), `elapsed_ms`, and optional bounded counts/modes (`file_count`, `skipped_count`, `total_bytes`, `exceeded`, `discard_pending`, `acknowledge_loss`, `history_scope`, `restore_mode`, `agent_access_enabled`); no paths, project names, or project IDs |
| `cloud_share_result` | Host Cloud Sync owner-sharing operation (`review`, `enable`, `replace`, `copy`, or `stop`) settles | `action`, `outcome` (`success` / `failed` / `cancelled` / `blocked`), optional allowlisted `error_code` (unrecognized codes map to `unknown`), `elapsed_ms`, optional `scope_version` (`1` / `2` / `3`), `included_count`, `excluded_count`, and `has_more`; no paths, names, project IDs, or share URLs |
| `cloud_sync_transfer` | A background Cloud Sync burst completes initial/reset bootstrap or transfers actual file changes/conflicts | `phase` (`initial` / `delta` / `reset_bootstrap`), `outcome` (`synced` / `needs_attention` / `offline` / `paused`), optional allowlisted `reason`, `elapsed_ms`, `uploaded_files`, `downloaded_files`, `deleted_files`, `uploaded_bytes`, `downloaded_bytes`, `conflict_copies`, `skipped_files`, and `passes`; omitted for idle no-op polls |
| `cloud_sync_health_changed` | A synced project transitions into, changes reason within, or recovers from a degraded background sync state (`needs-attention`, `offline`, or automatic `paused`) | `transition` (`entered_degraded` / `reason_changed` / `recovered`), `from_status`, `to_status`, optional allowlisted `reason`, optional `exceeded` quota dimensions, and `degraded_duration_ms` on recovery; deduplicated across retries |
| `project_entry_result` | Host project-open operation settles | `outcome` |
| `project_folder_scope` | Pre-entry folder scope inspection settles on the host, or the renderer presents/resolves a folder-scope warning or slow-loading switch prompt | `stage`: inspect / dialog / loading; bounded `outcome` (including `choose_suggested` for one-click personal folder shortcuts and `listing_truncated` when initial listing stops at its scan budget); optional `warning_kind` (`broad_root` / `large_folder` / `slow_folder`), `bucket_kind` (`personal_bucket`), and host `elapsed_ms`; no folder paths |
| `project_setup` | First-chat project setup offer is injected for a project without root `AGENTS.md`, or an interactive Agent turn creates root `AGENTS.md` | `stage`: offered / completed; `runtime`, optional `turn_id`; `offered` includes `had_claude_md`; `completed` includes `trigger` (`first_chat` / `later_chat`); no folder paths or prompts |
| `agent_turn_started` | Submission preparation, or first host acceptance when the submission report is missing | `runtime`, random `turn_id`, `source`: renderer / host |
| `agent_turn_stage` | Host observes a significant execution boundary | `runtime`, `turn_id`, `stage`, per-turn `sequence`, bounded correlation context |
| `agent_turn_finished` | Submission completes, fails, is blocked, cancelled or interrupted | `runtime`, `turn_id`, `outcome`, `source`, optional `reason`, last stage, sequence and observation times; duration only for an observed end; host-observed `tool_summary` when available |
| `agent_permission_result` | An Agent applies a local rule, refuses a protected operation, completes an Auto review, or shows/settles an approval card (including host-side sensitive-read approvals) | `runtime`, `turn_id`, `permission_mode`, fixed `decision` (distinguishing `card_allow`, `card_allow_session`, `card_switch_turbo`, `card_deny`, `card_cancelled`, `card_timeout`, `policy_deny`, `local_allow`), optional fixed `reason` (including guardrail categories `shell_destructive`, `shell_sensitive`, `shell_privilege`, `shell_network`, `shell_package`, `shell_protected_dir`, `outside_project`, `sensitive_read`) and optional `tool_operation` |
| `agent_turn_friction` | Non-fatal in-turn user friction or upstream CLI protocol degradation | `runtime`, optional `turn_id`, fixed `kind` (`turn_retry`, `model_fallback`, `native_read_redirect`, `unsupported_protocol_call`, `user_input_unsupported`, `steer_deferred`), optional `attempt` and bounded `reason` |
| `scheduled_task_run_result` | A scheduled or manual unattended task run completes, fails, is stopped, or is refused before starting | optional `runtime`, `trigger` (`schedule` / `manual`), `outcome` (`completed` / `failed` / `stopped` / `missed`), optional fixed `reason` and `elapsed_ms` |
| `agent_model_call` | One observed hosted response or permission-review attempt settles | `turn_id`, accounting `call_id`, `attempt`, `purpose`, elapsed time, available HTTP status and token counts |
| `agent_request_size_refused` | The local upload ceiling or gateway refuses a hosted request by size | `turn_id`, boundary, request byte count, and media part count and encoded bytes where available |
| `agent_runtime_start_result` | One StashBase Agent/Pi startup attempt settles, including history and prewarm | `purpose`, `outcome`, `stage`, `attempt_id`, optional `retry_of`, `elapsed_ms`/`first_output_ms`, phase `timings`, runtime version and optional diagnostic |
| `agent_runtime_stop_result` | Managed Pi/Codex/Antigravity retirement succeeds, times out, or closes after timeout | `purpose`, initiating `reason`, stop `attempt_id`, original process-start ID, elapsed/deadline, exit/pipe observations and bounded termination evidence |
| `agent_connection_closed` | Host observes a physical socket drop, replacement or deliberate close | `runtime`, shared `context.connection_id`, close code when available, initiator, reason and available process evidence |
| `agent_connection_reattached` | Host accepts a replacement transport and its replay cursor | `runtime`, available `turn_id`, old and new connection IDs and replay frame count |
| `http_request_lifecycle` | Host observes a slow local JSON request or a response closing before completion | `request_id`, `state`: pending / finished / closed, `elapsed_ms`, `headers_sent`, optional `http_status`, method, route template and available host instance ID |
| `document_write_result` | Versioned editor save settles | `outcome`; success includes `changed` |
| `project_file_operation` | Shared project file operation (`read`, `write`, `edit`, `list`, `search`, `move` or `delete`) settles | `operation`, `origin`, `outcome`, optional runtime and turn/request correlation; write/edit successes include `changed` |
| `project_folder_inventory` | Project reconcile completes on folder open or when preparation queues, pauses, evicts, switches to on-demand mode, or records failures | `trigger`, sanitized `folder_path`, file/format counts, ready/queued/skipped counts, derived store bytes, free disk bytes, scan timings, optional `on_demand` flag when scan budget switches the folder to on-demand mode, and up to 5 excluded-dir samples |
| `preparation_wave_finished` | A folder's background preparation wave drains, pauses at a resource boundary, or is interrupted on close/shutdown | `wave_id`, sanitized `folder_path`, `trigger`, `outcome`, `batches_run`, per-format succeeded/failed counts, `failed_by_kind`, source and extracted byte totals, derived bytes, free disk bytes, wall/work/max timings, slowest file path and up to 5 failed path samples |
| `project_search_observed` | Keyword search returns zero matches, skips unprepared PDF/DOCX files, or hits a search budget | `origin`, optional `runtime`/`turn_id`/`request_id`, sanitized `folder_path`/`path_prefix`, `elapsed_ms`, scanned/matched counts, `truncated_by`, `skipped_by_reason`, `skipped_other` and up to 5 skipped path samples; never records the search query |
| `prepared_text_unavailable` | A PDF or DOCX read, chat attachment context probe, Claude native read redirect or DOCX preview encounters missing prepared text | `surface`, `format`, `reason`, optional `failure_kind`, `origin`, optional `runtime`/`turn_id`/`request_id`, sanitized `folder_path`/`file_path`, `enqueued_on_demand` |
| `preparation_user_action` | Reader manually triggers Reprocess or resolves a large-queue preparation confirmation (`continue` / `defer`) | `action`, sanitized `folder_path`, optional `file_path`, `format`, `previous_state` and `remaining_count` |
| `account_sign_in_prompt` | Sign-in modal is shown, skipped, or dismissed without signing in | `entry` (`launch` / `agent` / `sidebar` / `titlebar` / `settings` / `other`), `outcome` (`shown` / `skipped` / `dismissed`) |
| `account_login_started` | A Google OAuth or email OTP sign-in flow starts | optional `method` (`google` / `email`), optional `entry` |
| `account_login_result` | Google OAuth or email OTP sign-in completes, fails, is cancelled, or times out | `outcome`, optional `reason` (`user_cancelled` / `superseded` / `timeout`), optional `method` (`google` / `email`), optional `entry` |
| `account_oauth_exchange_result` | Each desktop OAuth code exchange attempt settles | `request_id`, `attempt` (1–2), `outcome`, `elapsed_ms`, `network_stage` (`relay` / `upstream` / `response`), optional `diagnostic` |
| `account_signed_out` | Local account is signed out | None |
| `$identify` | Verified account links its preceding anonymous identity | `$anon_distinct_id` |
| `billing_checkout_result` | Host obtains a verified Checkout page or fails | `outcome` |
| `billing_portal_result` | Host obtains a verified management page or fails | `outcome` |
| `subscription_observed` | Hosted API confirms subscription rights; unchanged polling is suppressed | bounded `plan`, `paid`, `cancel_at_period_end` |
| `agent_setup_result` | Agent setup settles or connection fails | `runtime`, `stage`, `outcome`, optional `failure_stage`, optional `sign_in` (`browser_mode`, `url_capture`, `url_source`, `url_capture_ms`, `launcher_error`) and `diagnostic` |
| `agent_setup_stage` | Discovery, installation, authentication or MCP stage starts or succeeds | `runtime`, `attempt_id`, `stage`, `outcome` |
| `agent_sign_in_browser` | Renderer opens a captured native sign-in page or user triggers a manual recovery link/copy | `runtime`, optional `attempt_id`, `action` (`auto_open` / `manual_open` / `copy_link` / `copy_command`), optional `outcome`, `elapsed_ms`, `window_blurred` |
| `application_error` | Unexpected host, renderer, agent or native failure (5xx, crashes, unrecoverable transport loss, tool timeouts/unknown errors) | `source`, `operation`, optional `runtime`, detailed `diagnostic`, `occurrences` |
| `application_warning` | Expected refusal or degraded continuation, such as HTTP 4xx, quota/auth/version/size-limit turn refusals, expected tool rejections (`permission_denied`, `not_found`, `edit_mismatch`, etc.), recoverable disconnects, broken user media, or unreadable legacy encodings | Same as `application_error` |

`app_active` and each document activity/format category are limited to once per UTC
minute across windows. They are not heartbeats. Idle background processes,
restored tabs, automatic source refresh, and streamed agent output alone do not
create active days. Read engagement is a surface-interaction proxy: it cannot
prove comprehension, and silent reading without interaction is not counted.
Editing events contain no text or keystrokes. Unchanged saves report
`changed: false`; changed saves and completed turns are measurable results, not
proof of writing quality or user satisfaction. Agent file writes are not inferred
from generated replies. `project_entry_result` measures settled host open
operations and excludes picker cancellations and acquisitions that never reach
the open operation; `project_entry_action` separately records Welcome/sidebar
Open and New project initiations and picker/dialog cancellations without paths
or project names. `template_interaction` records catalog browsing, template
detail opens, template use starts, and template create-dialog cancellations in
PostHog using only the public catalog `template_id`, separate from the
identity-free public download counter `template_download_completed`. Neither
`project_entry_action`, `template_interaction`, nor `project_publish_action` creates active days.
`project_publish_result` measures host-settled Publish previews, first publishes,
updates, unpublishes, and cancellations without recording folder paths, titles,
slugs, or public URLs. Likewise, `cloud_sync_action`, `cloud_sync_operation_result`,
`cloud_share_result`, `cloud_sync_transfer`, and `cloud_sync_health_changed` never
record local paths, file names, cloud project names or IDs, device names, or share
URLs, and never create active days. Passive Cloud Sync polling (`status`, `usage`,
`published-projects`, `agent-access`, share `status`/`read`, and idle `synced`
background ticks) emits no telemetry; background transfer summaries coalesce
multi-pass bursts and fire only on initial/reset syncs or actual file transfers/conflicts,
while health transitions are deduplicated per binding state and reason.

In Electron, genuine keyboard, pointer and wheel input inside focused embedded HTML also
contributes to foreground activity and the active document's read engagement.
The main-process input bridge forwards only the input kind; it does not forward
keys, text, coordinates or document messages. Scripted DOM events, automatic
page changes and background frames do not establish engagement. Browser-only
development lacks this Electron bridge.

`project_file_operation` measures the shared project operation boundary
(`read`, `write`, `edit`, `list`, `search`, `move`, and `delete`). A live
attributed Agent session supplies `origin: agent` and its runtime; otherwise the
accepted transport supplies `mcp` or `http`. Successful writes/edits use the
actual source transaction's `changed` result. An edit's internal read is not
counted again, and cancelled searches do not emit a failure. Paths, content,
content hashes and separate write-diagnostic attachments are absent. Native
runtime filesystem operations and shell commands that bypass this boundary
remain outside these file-operation counts. These operations describe workload
and observed source changes; they do not establish human foreground activity.

Runtime values are stashbase, claude, codex and antigravity. Outcomes are success, failed,
cancelled or blocked; saves use conflict. Agent turns additionally use interrupted when execution continuity was lost without a confirmed result. Durations are under 10 seconds,
10–60 seconds, 1–5 minutes, or over 5 minutes. Diagnostic context can include
model/runtime version, native session/connection ID, WebSocket close code/clean flag, tool call ID/category, model call ID/attempt, method and route, target
update version, setup stage, exact elapsed milliseconds and request/turn IDs.
Setup attempts have unique IDs and retries point to the preceding failed attempt.
An installation success followed by authentication failure means the executable
was installed and verified but is not signed in. For native sign-ins,
`agent_setup_result.sign_in` records only non-PII capture metadata (`browser_mode`,
`url_capture`, `url_source`, `url_capture_ms`, and `launcher_error`, never URLs
or query parameters), and joins by `attempt_id` with renderer `agent_sign_in_browser`
observations (`auto_open`, `manual_open`, `copy_link`, `copy_command`, launch
outcome, and whether the window lost focus after opening).

Diagnostics preserve original messages, error names and codes, HTTP/exit status,
provider request IDs, causes, stack traces, React component stacks and bounded
process stdout/stderr and error response bodies. They preserve paths and explanations instead of replacing
them with generic summaries. Messages/output are bounded to 8,000 characters,
stacks to 16,000, and causes to four; truncation preserves the beginning and end
and is marked. Each serialized diagnostic also has a 128 KB byte ceiling. Arbitrary provider objects are never serialized. Bearer/basic
credentials, credential assignments, common API keys, private keys, URL passwords
and cookies are filtered at capture and again before sending. This is targeted
filtering, not a promise to remove every personal detail from diagnostic prose.

HTTP response diagnostics include the status even when a 2xx response cannot
be decoded, its content type, the shared request ID, and the original
parsing/read cause. Requested cancellation is excluded. StashBase Agent failures
can include the native message ID, finish reason and token counts, plus the
current gateway request ID, retry attempt, byte/frame counts, stream-end and
DONE markers, finish reasons and explicit provider/transport errors. Stream
observation retains protocol metadata only, not replies, tool arguments or
prompts. Missing provider explanations remain missing; request IDs support
follow-up investigation rather than implying a known root cause.

The renderer (including multipart attachment and file-import requests) and native scheduled-task HTTP client generate a random UUID before
each request in `x-stashbase-request-id`. The host accepts a valid UUID or replaces
it, returns it as `x-request-id`, and uses it in its diagnostics. A timeout before
response headers can therefore retain the same ID as a host observation. Native
scheduled-task failures retain it in `diagnostic.request_id`; renderer failures
also expose it as the event's `request_id`. This identity grants no access and is
not a replay or deduplication key. Requests are not retried by these diagnostics.

Multipart `attachment` and `upload` failures also attach bounded batch metadata
in `context`: `file_count`, `total_bytes`, `max_file_bytes`, `zero_byte_files`,
deduplicated lowercased `file_extensions` (at most 10, never filenames or paths),
deduplicated `file_mime_types` (at most 10), `elapsed_ms`, and entry `action`.
After a transport failure, the renderer probes a 1-byte slice of up to 25 files
to record `unreadable_files` and a bounded `unreadable_error`, classifying
unreadable local handles (`file_unreadable`) and client-side attachment limit
refusals (`file_too_large`, `batch_too_large`, `too_many_files`) as
`application_warning` while keeping readable transport drops (`fetch_failed`) as
`application_error` (except during OS suspend windows).

`http_request_lifecycle` is an observation, not an application failure or an
activity event. `pending` means a correlated JSON request has remained open for
ten seconds; it does not establish a hang or impose a new request deadline.
`finished` follows that observation when the host ends its response; it does not
prove that the client received or decoded it. `closed` means the response closed
before it finished, including deliberate cancellation, and does not identify
which process or network component caused it. Each tracked request produces at
most one pending and one terminal observation; ordinary fast completions produce
none. The host tracks at most 100 concurrent requests, excludes assets, diagnostic
delivery and event streams, and uses the existing shared observation admission
budget. Account or consent changes retire these optional observations. Fast
requests create no telemetry storage work. Admission or delivery loss means a
missing record cannot establish that a request never reached the host.
Metadata contains only method, a registered route template or allowlisted service
name, timings, status and ephemeral correlation IDs; it contains no query,
request/response body or user-supplied path components.

For desktop startup, filter the three `server_start_*` events by
`installation_id`, then group by `app_session_id` and `attempt_id`. The last
entered `stage` is `network`, `arbitration`, `spawn`, `waiting_ready`, or `ready`.
`context.process_start_id` joins the owned child. Terminal events carry
`context.startup_stage_ms`, accumulated monotonic milliseconds in each entered
stage, including any port fallback. `elapsed_ms` includes setup and arbitration as well
as readiness; it excludes the later diagnostic upload. A first-use failure is
anonymous until a subsequent sign-in links that identity. An initiation without
a terminal event can mean abrupt termination or lost delivery, not a proven hang.
The waiting-ready stage cannot by itself distinguish module loading, OS scanning
or another child-process stall.

Allowance-query failures keep the local response status separate from the
upstream status/request ID or original network cause. Agent startup
exit diagnostics retain a bounded stderr tail and available exit code/signal.
Pi startup stages are `prepare`, `spawn`, `waiting_ready`, `ready`, and
`cleanup` (retirement failed). Elapsed time covers preparation through settlement,
including failed-process retirement; first-output time is absent if no output was
observed. Optional `timings` separates monotonic, rounded-millisecond
`prepare_ms` (including private configuration/directories), `spawn_ms`,
`ready_wait_ms` and `cleanup_ms`. Only entered phases are reported; old builds
omit these measurements. The ready timeout begins after process creation, so
total startup latency alone cannot identify a slow child.
Successful starts are retained as the latency denominator. A listening
announcement confirms the expected local address, not usable models or completed
work. Each physical retry has a new attempt ID and points to its failed attempt;
concurrent callers sharing a startup do not each emit a result. The history-list
entry retries a timeout/early exit once after retirement, without replaying tasks.
Use request ID to join its startup attempts to a terminal HTTP failure. Do not
count a recovered startup attempt as a failed user turn.

Owned host readiness outcomes carry `probe_result`, `probe_count`,
`probe_duration_ms`, `probe_timeout_ms`, `probe_max_timeout_ms`, per-result
`probe_results` counts for the final child, and, when observed,
`probe_first_connected_ms`, `probe_first_response_ms`, `probe_http_status` and
`probe_mismatch`. The first connected and response timings measure when main
first observed those outcomes during readiness. Results distinguish connection
refusal, connect timeout, response timeout, transport error, HTTP error, invalid
JSON, identity mismatch, explicit not-ready health and cancellation when the
child exits. The initial owned-child probe budget is 1 s, doubling after a
response timeout up to 5 s, within the same 30 s startup deadline. A successful
verified health response can include `context.startup_host` with child process
uptime at listen and first health request (`listen_ms`, `first_health_ms`), and
`event_loop_delay_ms` (maximum sampled delay during the bounded startup window).
Host logs include the listener, first health request and response completion
timings for failed-start correlation. Health content and mismatched-instance
metrics are excluded from telemetry. A listening log alone does not establish
readiness.

Codex process errors retain stderr and exit code/signal in the original cause.
`process_start_id` and `process_generation` distinguish replacements inside one
connection; `pending_rpc_methods` contains at most twenty method names and no
arguments. Host connection-close observations carry the same connection ID as
renderer errors. Known client/server closures have an explicit reason; unknown
socket loss remains unknown. Closure after a successful turn is not a failed turn.
The host reports an unexpected transport drop while a ready session is still
eligible to reconnect. A reattachment keeps the turn ID and uses the new
physical connection ID. If the reconnect window expires, the turn is recorded
as interrupted without counting the same socket closure again. The reason
distinguishes observed socket errors from closes without an error and sockets
replaced by an authenticated reattachment. Recovery tickets and frame contents
are absent from telemetry.

Electron reports OS `suspend` and `resume` as `native_lifecycle` observations
with operation `power-lifecycle`, the application session ID and the available
host instance ID. These observations can be correlated with socket closures;
proximity alone does not establish their cause.

An agent error immediately followed by an exit with the same explanation is
one diagnostic with the original cause; both notifications still reach the UI.

Tool failures report only fixed failure categories (`not_found`,
`permission_denied`, `invalid_arguments`, `timeout`, `path_rejected`,
`edit_mismatch`, `edit_ambiguous`, `version_conflict`, `unsupported_file`,
`conversion_unavailable`, `cancelled`, `command_failed`, or `unknown`). Explicit
codes and message prefixes, including MCP JSON-RPC error wrappers and bounded
structured native error envelopes, are classified locally. Codex and Antigravity
also use native terminal status and numeric command exit codes, even when the
display output contains no failure prefix. The diagnostic message includes the
fixed failure category; `diagnostic.exit_code` records an available exit code,
and `diagnostic.causes[].code` may record a recognized native error code or
bounded JSON-RPC error number. Tool output and document content are never
included in those reports. From schema 10, expected
tool rejections (such as `permission_denied`, `not_found`, `edit_mismatch`,
`conversion_unavailable`, `cancelled`, and `command_failed`) report as
`application_warning`, reserving `application_error` for `timeout` and `unknown`
failures; internal StashBase native-read redirects emit `agent_turn_friction`
(`native_read_redirect`) instead of a tool error. After an explicit user Stop,
an unspecified failure or generic command exit is classified as `cancelled`;
explicit error codes, timeouts, and other specific failure reasons retain their
classification.
Otherwise unrecognized failures stay `unknown`, and a tool failure alone is not
a failed turn.

An identical diagnostic is reported when first seen. Repeats within its window
(one minute for errors, ten minutes for warnings) are counted locally and sent as
one event when the window closes. `occurrences` is the number of times it happened
since the previous report of that diagnostic, including this one, so summing it
over time gives the real frequency. A failure that persists produces one event
per window; an isolated one produces a single event with `occurrences = 1`.
Counts not yet sent at shutdown join the delivery queue. Older builds omit
`occurrences` and reported warnings as `application_error`.

Native update checks and downloads classify recognized offline, network-change, suspended-network,
timeout, connection-reset/closed and DNS failures as warnings, including known GitHub latest-release error wrappers.
Release XML contents do not determine severity. Check warnings share a one-hour aggregation window,
since periodic checks are fifteen minutes apart. The first warning is immediate;
later reports carry the repeat count. Identity, source version and diagnostic
remain separate aggregation keys. Certificate, integrity, installation, and unexpected check/download
failures retain error severity. Transient local network, proxy, and HTTP/2/QUIC protocol errors on `http.account` likewise report
as warnings rather than `application_error`, while desktop relay and unexpected upstream 5xx stay errors.
The native `account-clock-skew` warning (`AUTH_CLOCK_SKEW`) reports one episode
when the authentication service's response `Date` differs from the device clock
by at least two minutes. Its context includes the signed `clock_skew_seconds`
(positive when the device is ahead), the direction, and the service's
`occurred_at`. Delivery uses that service time and survives a clock correction
before the native spool or queue drains. The warning rearms below one minute.
OAuth exchange observations correlate the generated request ID with the API HTTP
log even when response headers are absent. They preserve the safe transport or
HTTP error code, network stage, elapsed duration, and attempt outcome. The
one-time code, OAuth state, PKCE verifier, recovery ID, credentials, proxy URLs,
and request bodies are excluded. The host normalizes OAuth HTTP/body-read failures
and redacts the exact authorization proof and session token before publishing
login diagnostics. The terminal `account_login_result` remains one per login flow; attempt observations do not count as additional login failures.
Account setup failures report specific diagnostic codes for missing or malformed
API tokens, subject/session binding mismatches, invalid or expired token/session
lifetimes, and incomplete sessions. Credentials and raw token claims are excluded.
Queued native reports preserve occurrence order,
and shutdown queues pending repeat counts; opt-out erases them.

The scheduled-task clock asks the host for due tasks every minute. When the host
stops answering, only the first failed check is reported as an error, with its
request ID. The checks that fail after it are not reported. When the host answers
again, one warning gives how many checks failed in a row. Native operation names
such as `scheduled-task` and the `*-lifecycle` observations are reported as
named; unrecognized names become `other`.

Save, project-open and billing operations retain their initiating identity across
an asynchronous account switch. Admitted turns persist their initiating identity,
session, app version, start time and last observed stage. Renderer preparation
outcomes and host runtime outcomes converge on one terminal record. Its UUID is
the turn ID; duplicate terminal signals do not create another result. A bounded
recent-completion record also rejects delayed duplicate starts. Unknown terminal
IDs never manufacture a start.

`agent_turn_started` normally means submission preparation (`source: renderer`).
If that report is missing when the runtime accepts the task, the host establishes
the turn with `source: host` and its actual acceptance time. This is not a recovered
submission time; duration then starts at host acceptance. Earlier events without
`source` describe renderer submission. Late submission reports do not create a
second start or rewrite the recorded origin. Arbitrary stage/terminal observations
cannot establish a missing turn.
Stages are `preparing` (the initial record), `host_accepted`, `runtime_dispatched`,
`model_request_started`, `response_started`, `waiting_permission`, and
`tool_running`. Stages can repeat across model/tool calls; sequence numbers order
observations. Response start can mean received model headers or native output,
not a complete or useful answer. Claude/Codex/Antigravity expose native dispatch/output/tool
boundaries; only StashBase Agent's owned broker exposes individual model requests.
Stage events remain rate/capacity limited, but the pending turn's last stage is
saved even when a stage event cannot be queued. Streamed tokens do not write
telemetry state. The last stage establishes observation, not causation.

StashBase Agent host acceptance carries the initial permission mode. Each
permission observation carries the current mode and distinguishes a reviewer
verdict from a shown card and a reader decision. One request can emit all three
observations. The shell classification uses fixed categories for location,
known file changes, package changes and other commands. No command text,
arguments, paths, prompts, attachment names, or bytes are added by these events.

Hosted call observations include token counts only when the gateway provided
them. The accounting call ID is the gateway idempotency key. Retries sharing
that key are separate attempts and match one accounting record. Settled cost
comes from the service's ledger. For a local size refusal, the count is a lower
bound at the point the broker stopped reading. For a gateway refusal, the count
is the size of the forwarded request. Media sizes represent inline base64 data
without decoding the files. These events share the diagnostic rate limit.

From schema 8, host acceptance initializes a zero `tool_summary`. Each distinct
native tool result updates persisted `success`/`failed` counts and `by_category`
counts for read, write, shell, search, agent or other. The terminal carries that
summary, including on crash recovery; successful tools do not each create a queue
event. Call IDs are retained locally for per-turn deduplication, while tool error
diagnostics retain their existing call-ID correlation. An optional `by_operation`
breakdown identifies StashBase project reads, native reads, project moves, and
the shell categories using the same deduplicated results. The first 1,000 distinct
results are counted; later or invalid-ID observations set `limited: true`, making
the counts a lower bound. Missing summaries are unobserved coverage, not zero
work. Results reflect what the runtime reports, and successful tools do not prove
file changes or that the user achieved their goal. Renderer terminal reports
cannot supply or replace this host summary.

At the next healthy host launch, a retained unfinished turn becomes
`interrupted` with `reason: host_restarted` and `source: recovery`. Its actual
result and end time remain unknown: `recovered_at` is the observation time,
`last_observed_at` retains the previous host's evidence, and no `finished_at` or
duration is invented. Observed graceful exits distinguish app shutdown, update,
and other host shutdown. Original identity and app version survive recovery.
Turning collection off erases pending and recent turn records too.

Connection IDs are shared across the socket's endpoints from connection creation;
turn IDs bind accepted prompts and request-scoped context reads. Unrelated HTTP
requests never inherit a foreground chat's ID. A WebSocket 1006 is a lost close
handshake, not a diagnosis of network or process failure. Model failures are
reported at the broker even when the native adapter cannot relay them. Tool
failure facts exclude arguments/results and can coexist with a successful turn.
For turn outcome rates, use `agent_turn_finished.outcome`; join tool failures by
`turn_id` to inspect the same turn's subsequent result. Count tool failures
separately by category. A failed meaning-search tool followed by a successful
terminal records tool degradation during a normally ended turn. A turn ID does
not identify a task across retries in later turns, and a successful terminal does
not prove that an earlier difficulty was resolved. Missing terminal evidence is
unknown, not inferred success.
For 1006 investigations, join host connection records to native lifecycle records
by `context.window_id` and `context.host_instance_id` (or the corresponding
fields in `context.process_exits` for a grouped incident). These are ephemeral UUIDs,
not project paths. Main records renderer load/exit, actual window closure and host
exit, with available PID, webContents ID and app-session UUID. Expected closure
uses `native_lifecycle`, and expected child-process teardown during app shutdown
(such as `network-service` exiting with `killed` or `SIGTERM` exit code `15`/`143`)
is filtered out; a renderer crash or unexpected host exit remains an
`application_error`. Abnormal native process exits within two seconds of the
first exit in the same application session are imported from the native spool
as one `application_error` with code `NATIVE_PROCESS_EXIT_GROUP` and
`occurrences = 1`. Different known hosts, analytics identities, accounts,
source versions and distributions remain separate. The grouped event retains
the first exit's UUID and occurrence time, the host diagnostic when present,
and bounded `context.process_exits` entries with each observed process,
reason, exit code/signal, relative time and available window/host/PID identities.
The list records observations rather than claiming a common cause; isolated
exits retain their original diagnostic. Normal lifecycle observations are
reported independently. Socket errors retain code/errno if emitted. Their absence
is not proof of a clean exit. OS process IDs alone are not stable join keys.
Extractor launch failures preserve numeric errno, syscall and bounded launch
attempt count, without adding command arguments or environment variables.
Error context may include native session IDs and diagnostic paths; turn events
contain no conversation content.

Checkout success means a page was obtained, not that payment succeeded.
`subscription_observed` means confirmed rights, not a new charge: the same account
can be observed on multiple devices or after signing back in. Revenue, invoices,
refunds and a complete purchase ledger require the hosted billing service and are
not measured by desktop events.

## Delivery and turning collection off

The host keeps privacy preferences and analytics identity in the owner-only
application configuration, and atomically persists bounded, validated event
envelopes, pending turns, and delivery checkpoints to a dedicated owner-only
local spool under application data (debounced asynchronously during normal use
and flushed on shutdown) before sending. The queue holds at most 500 events for
30 days, so events left unsent when the app closes are delivered at the next
launch even after a gap of several weeks. Desktop delivery follows the operating
system's proxy settings, including automatic proxy configuration, through the same
private network relay as account sign-in; it never falls back to a direct
connection. Standalone source servers without Electron connect directly.
Events leave in batches of up to 50 events or 1 MB, with a 12-second request
deadline. Network failures, timeouts, rate limiting and service failures retry
with bounded backoff. A refused batch is retried one event at a time, so only
the refused events are dropped. UUIDs, event times,
identities, app versions and distributions stay fixed during retry and across process restarts.
PostHog receives the stable event UUID for deduplication. Admission has two
per-minute budgets of 120 events: one for diagnostics and progress observations
(errors, warnings, turn stages, runtime start/stop, connection closes, setup
stages and native lifecycle), and one for operation results such as saves,
project entry, sign-in and billing. A burst of failures therefore cannot hide a
save made in the same minute. `app_opened`, `app_active`, `document_engaged` and
turn starts with a turn ID are bounded by their own suppression or the
pending-turn limit instead. Up to 100 admitted pending turns each reserve
one of the 500 queue slots for their terminal record. Terminals consume that
reservation without ordinary rate limiting; queueing the terminal and removing
the pending record are one atomic write. Full queues refuse new starts and other
events rather than evicting identity links or reserved terminals. Pending records
and up to 500 recent-completion IDs expire after 30 days. Local storage failure,
expiry and permanent ingestion refusal still limit delivery. Independently
arriving host observations other than acceptance can wait briefly for an admitted
start. This bounded race buffer cannot infer a missing submission; actual host
acceptance supplies its own start as described above.

Collection never waits on network delivery to complete a writing operation or
shutdown; an in-flight request is abandoned at shutdown and its events remain queued. The host re-reads current configuration after each outbound request so
an acknowledgement cannot overwrite newer preferences or newly queued work.
Renderer usage delivery keeps at most 100 outstanding reports in memory and makes
at most three attempts, retaining the event UUID and occurrence time. Local intake
confirms saved admission, duplicates, disabled/stale collection or temporary refusal;
only temporary failures retry. Account/privacy changes and host replacement discard
older renderer requests. These short retries do not survive a closed renderer and
never resend an Agent task. There is no second durable renderer queue.
Renderer error delivery queues up to 100 errors and retries each up to three times.
Native processes spool up to 50 bounded diagnostic records for 30 days, including startup,
renderer/child-process crashes, MCP startup and actual updater failures. The host
imports them every five seconds or on shutdown, retaining occurrence time and
source version. Process-exit correlation waits for its two-second window to
close; a shutdown during that window leaves the original files for a later
healthy host. Generic native diagnostics captured before any host can run are
recoverable only after a later healthy launch; a full spool can lose further errors. Normal lifecycle observations
stop admission at 25 pending records to leave room for failures.

Desktop server-start facts have a separate main-owned spool under the application
data directory's `server-start-telemetry/events`. They can upload without a host
or renderer, using Electron's system-proxy transport. It admits at most 50 events
and stops admitting initiations at 25 to reserve space for terminal outcomes;
records expire after 30 days. Offline attempts retry with their original UUID,
time, version and identity at the next launch or terminal event. Each drain has
a 1.5-second deadline; a startup failure waits for an existing drain and one
final drain before showing its blocking native dialog. Normal entry never waits
for delivery. Opt-out erases this spool and the initial anonymous seed and aborts
active transmission. An admitted collector cannot recreate deleted startup data,
including when opt-out overlaps event publication or configuration persistence
fails. A retired collector cannot resume after a later opt-in. Unreadable
preferences fail closed. Ingestion acceptance
does not prove dashboard visibility, and a permanently refused event is discarded.

Queue expiry, saturation, unavailable local storage, ingestion rejection and
uninstall can still lose events. HTTP acceptance alone does not establish that a
provider's identity merge or dashboard query has completed.

Schema 8 adds cumulative delivery checkpoints to event properties. Optional host
`delivery` and renderer `renderer_delivery` each carry `series_id`, `started_at`
and bounded `counters`. The host snapshot is saved at admission and remains
unchanged through retries; the renderer snapshot is fixed at its first send.
Later events can expose newer counts. These are metadata on existing events,
with no heartbeat or second delivery queue.

| Checkpoint counters | Interpretation |
|---|---|
| Host `attempted`, `accepted`, `duplicate`, `invalid` | Capture admission attempts, accepted events, suppressed duplicates and invalid capture input |
| Host `queue_full`, `rate_limited`, `turn_limit`, `missing_start`, `stale` | Refusals caused by capacity, rate, pending-turn count, missing start or stale renderer/identity context |
| Host `storage_failed` | Storage failures observed after collection is known to be enabled; unreadable storage can also prevent recording this count |
| Host `delivered`, `transport_failed`, `rejected` | Acknowledged envelopes, retryable outbound failures and permanent ingestion refusals, counted per envelope in each batch; a refused batch counts only after its events are retried singly |
| Host `expired`, `invalid_queued` | Expired or invalid/excess queued envelopes removed during validation |
| Renderer `generated`, `coalesced`, `invalid`, `overflow` | Recorder calls, activity reports suppressed within the minute, invalid input and reports refused by the outstanding-request limit |
| Renderer `requests`, `accepted`, `duplicate`, `refused`, `exhausted` | Local send attempts, acknowledged admissions/duplicates, permanent local refusals and reports that exhausted three send attempts |

Compare the latest checkpoint or counter deltas within each series; never sum
the snapshots attached to events. `attempted` counts capture admissions,
including retries, while `delivered` also includes identity and recovery
envelopes. These counters do not form a single generated-minus-delivered loss
equation. The local `GET /api/telemetry/delivery` returns the latest readable host
checkpoint, or null when unavailable or collection is off. It can be newer than
the last uploaded snapshot.

Renderer counters live only in memory for their collection period. Disabled,
discarded or explicit host-reset receipts retire that period. The host omits
checkpoints spanning its account/privacy boundary or an earlier host lifetime;
renderer restart creates a new series. A final window close with no later
event, storage failure, opt-out or uninstall can leave the last interval unknown.
These checkpoints help explain missing reports but cannot prove complete receipt.
Treat them as installation/renderer delivery health, never as a person's usage
or active time.

Turning collection off cancels pending requests and removes the queue, all local
analytics identities, native diagnostic files and suppression markers. There is no final opt-out network
notification. A persistence failure still stops this process and shows failure;
relaunch suppression is guaranteed only once the choice is saved successfully.
Already transmitted events cannot be recalled or deleted by this switch.
Re-enabling starts fresh local IDs and never backfills disabled activity. If still
signed in, new activity is again associated with that account, including its
existing PostHog person history.

### First-party installation attribution

Website download attribution uses a random, expiring download ticket. The Windows
installer can write the opaque ticket to its installed resources, and the
website can hand a ticket to the app through its registered browser return link.
The host claims the ticket with the existing `installation_id` through the
first-party API. Native email signup can carry that proof; browser Google login
can carry the proof or the consented installation ID so the API can associate
its first-party website cookie. No website URL, referrer, raw cookie, or ticket
is sent to PostHog by the desktop. The API retains unclaimed tickets for 30 days
and claimed installation attribution for 180 days. Account attribution is
recorded on verified account creation. The usage preference suppresses desktop
claims and cancels pending retries immediately; re-enabling does not reuse the
old installer ticket. Website/browser account attribution is governed by the
website privacy notice separately. A copied or renamed installer, direct or
Store download, or browser that loses its cookie or skips the app handoff can
leave attribution unknown.

## What is never sent

Documents, chat transcripts, prompt/reply payloads, search queries, hardware
fingerprints, screenshots, clipboard contents, full raw logs or content hashes are
not collected as analytics fields. Known credentials are filtered from diagnostic
text. File/project paths, URLs and personal details can occur inside an error
message, stack or bounded process output; these diagnostic details are retained.
There is
no DOM click payload capture, session replay, pageview tracking or AI tracing.
Authenticated activity creates person profiles using the stable account ID;
unidentified events request no profile. IP and GeoIP enrichment are disabled in
payloads. The receiving service still sees the connection IP; operators must
also disable IP retention in PostHog.

## Return views

StashBase is used on demand: people open it when they have something to read
or write, and gaps of one to three weeks are normal. These views therefore ask
whether a person came back within a window, not whether they appeared on one
exact day.

Use schema version 3 and later, the UTC calendar and event occurrence time.
Keep installation and person views separate. In person views, use PostHog's
resolved person identity so linked anonymous and authenticated histories count
once; do not simply coalesce each row's user ID with its installation ID. Later
identity merges can change historical cohort membership. Never filter the
initial population to signed-in people only.

**Core use** is `document_engaged` (read or edit) or `agent_turn_started`,
including blocked attempts; inspect success and failure separately. A person's
entry day is their first core-use day, and day N is N calendar days after it.
Entry cohorts group people by the UTC week (starting Monday) of their entry day.

The dashboard has three measures:

| Measure | Population | Counts as returned | Final |
|---|---|---|---|
| 7-day return | Weekly entry cohort | Core use on any of days 1–7 | 14 days after the cohort week starts |
| Next-month return | Weekly entry cohort | Core use on any of days 30–59 | 66 days after the cohort week starts |
| Weekly active people | Everyone | Core use during that UTC week | When the week ends |

A cohort's value is its returned people divided by all of its people, never an
average of daily percentages. Until the last member's window has elapsed, show
the cumulative value so far and mark it in progress. It can only rise, so it is
a lower bound: an in-progress value above the previous cohort's final value
already shows improvement, while a lower one needs the final value. Show no
value before any member has reached the window's first day.

7-day return shows whether first use was worth coming back for. Next-month
return shows who is still using after the first month. Its 30-day window keeps
long gaps from counting as loss, and it excludes people who came back once and
then stopped. Weekly active people shows the overall direction without waiting
for cohorts to finish.

Other saved views:

- **App-open return:** the same windows with `app_active` as both entry and
  return, separating opening the app from core use.
- **After first result:** entry is the first successful `agent_turn_finished` or
  successful `document_write_result` with `changed = true`; return is later core
  use in the same windows. This measures return after a result, not only among
  people who log in.
- **Activation funnel:** first active use → successful project entry → core
  attempt → first result. Login is an optional branch, not a universal prerequisite.
- **Account funnel:** login started → login success → subsequent core use.
- **Desktop subscription funnel:** Checkout page obtained → confirmed paid rights.
  Deduplicate by person and label it observed conversion, not payment revenue.

Use unique installations for installation views and resolved persons for person
views. Break down event-time OS, version, mode and agent runtime; do not
substitute mutable current profile properties for cohort-entry attributes.

These views describe reporting activity, not all users. Missing events can mean
offline use, blocked transport, opt-out, reinstall or abandonment. A person
without next-month return was not observed in that window, which is not
confirmed churn. Historical schema-2 installation counts are not directly
comparable with schema-3 person or foreground return.

For sustained-use reviews, show each resolved person's last 7 and 28 days of
distinct use days, foreground/document interaction, Agent workload and observed
changed writes separately. Add affected turn outcomes, latest occurrence and
delivery coverage. Keep internal users with an explicit label, and compare app
versions and schema coverage before ranking. High turn counts can include retries;
low counts with incomplete delivery are insufficient evidence of low use. File
operations and tool results supplement the existing core-use definition without
turning automated work into human active time.

### Backend activity supplement

The agreed operator reporting extension counts all hosted AI request attempts,
including Agent calls, as activity. Automatic
background requests count under this definition; it does not establish foreground
engagement. This supplement is not yet connected to the saved PostHog views.

Use each request's original creation time and the same UTC calendar. Ledger
settlement, reconciliation, refunds and other updates do not establish another
active day. Include failed attempts that reached the request ledger; activity is
independent of payment or successful completion. Re-reading the same request
does not change its original activity date. A real later call attempt counts on
its own start date; embedding retries can reuse a ledger row, so the original
row's creation time alone is not a complete history of call attempts.

Resolve the backend account's auth subject to its PostHog person before unioning
activity days. Preserve linked anonymous history and deduplicate by person and
day. Backend accounts with no PostHog identity still count once in weekly active
people. For the existing core-entry return view, retain first observed core use
as entry and accept either core use or a backend request in its return windows.
Do not infer new-user entry from the first retained backend request: request
history can be pruned. Label supplemented views explicitly so they are not
mistaken for desktop core-use-only measures.

This is a reporting join over existing operational records, not a change to
desktop collection or its opt-out. Do not manufacture desktop events or replay
disabled client activity to fill gaps. Until the backend source and identity
join are verified, missing PostHog return remains unobserved return, not confirmed
inactivity or churn.

## Turn diagnosis views

For schema 5 and later, join starts, stages, terminal results and diagnostics by `turn_id`,
using `connection_id` for pre-prompt connection failures and request IDs for
specific HTTP/model calls. Inspect sequence and occurrence/observation times,
not ingestion order. Keep the original app version and installation in breakdowns.

Track missing results separately from confirmed failures and recovered unknown
results. A start without `host_accepted` has no evidence of execution; a start
with later stages but no terminal has a different diagnostic scope. A 415 only
belongs to a turn when its originating request carries that turn ID. Tool errors
and recovered request attempts are not themselves terminal turn failures.

Set age thresholds by stage and allow an offline-delivery grace window. Waiting
for permission is user-dependent and must not use a model-response timeout.
These views report missing observed results, never proven hangs, crashes or churn.
Production saved views/alerts and provider receipt require separate operator
verification; local tests use replaced transport.

## Implementation and operator setup

`server/telemetry.ts` owns host identity, admission, session attribution, opt-out and
transport. The desktop startup exception is owned by `server/server-start-telemetry.ts`;
`server/telemetry-state.ts` shares only the initial anonymous seed without
letting main write the host configuration. `server/telemetry-state.ts` validates
persisted envelopes and maps them to the Capture API. The event allowlist is
`shared/protocols/http/telemetry.ts`; renderer intake accepts only renderer-owned
facts. Authentication and billing facts cannot be supplied by renderer event
requests. No analytics SDK or remote configuration runs.

`shared/telemetry-destination.json` contains the public PostHog ingestion token
and host, never a Personal API key or secret. Forks should clear or replace it.
Disable IP retention in the receiving project and choose its event retention
period independently from the 30-day local delivery limit.

### Testing and development

Node test workers, `NODE_ENV=test`, Vitest and Jest processes automatically disable
production collection and native diagnostic spooling, even if they inherit
`STASHBASE_PACKAGED=1`. The shared host-test fixture also passes
`STASHBASE_TELEMETRY_DISABLED=1` to descendants. Collection unit tests use explicit
fixtures with fake transport; production-admission tests replace transport before import.

For manual checks or development sessions that should not count as usage, set
`STASHBASE_TELEMETRY_DISABLED=1` before starting an app/server process, whether
running from source or a packaged build.

It suppresses all collection and queue delivery, including identity links,
without changing saved preferences or analytics state. Settings cannot override
it. Verify `/api/telemetry` reports `available: false` before exercising flows.
Smoke launchers set it themselves. For example:

```bash
env -u ELECTRON_RUN_AS_NODE STASHBASE_TELEMETRY_DISABLED=1 pnpm dev

env -u ELECTRON_RUN_AS_NODE STASHBASE_TELEMETRY_DISABLED=1 \
  /Applications/StashBase.app/Contents/MacOS/StashBase
```

Windows PowerShell uses `$env:STASHBASE_TELEMETRY_DISABLED = '1'`; Linux sets it
before the AppImage launch. Reapply it for each process, including updater tests.
Use isolated test profiles. Tests of collection replace the transport with a
local sink and never send test events to production PostHog.

Protocol references: [Capture API](https://posthog.com/docs/api/capture),
[identity linking](https://posthog.com/docs/product-analytics/identify),
[anonymous and identified events](https://posthog.com/docs/data/anonymous-vs-identified-events).

### Agent cleanup outcomes

Count `agent_runtime_stop_result` with `outcome=timeout` as cleanup failures.
A later `closed_after_timeout` with the same `attempt_id` confirms final closure;
it is neither another failure nor a successful original operation. The same
caught timeout is not counted again as a generic application warning/error.
Successful closes provide the denominator for timeout rates. Process purpose
separates history, chat, prewarm and model readers; the first initiating reason
identifies expiration, replacement, scope/window closure or shutdown.

Windows termination evidence distinguishes taskkill still pending, spawn failure,
nonzero exit and direct-kill fallback, with bounded credential-filtered errors.
An observed leader exit without pipe closure differs from a leader that has not
exited. Windows does not report process-group presence as if it were observed.
Neither fact alone establishes the cause of a slow close. Returning activity,
editing, and the next successful Agent turn remain separate measures of recovery.

## Template download counts

`template_download_completed` is a host-only fact: a template copy's files have
been published and its project registered. `template_id` is the stable catalog
ID and `operation_id` is the import receipt UUID. Recovery of the same receipt
never creates another completion. Window-entry failure does not undo a copy;
opening that copy again does not count. Ordinary GitHub imports, failed copies,
and cancellations before publication do not emit this event.

The existing queue delivers these facts to StashBase's public download counter,
not PostHog. Only the two IDs leave this delivery path: no account, installation,
local directory, project name, document or conversation content. Collection,
opt-out, test suppression, expiry and bounded retries follow the same rules as
other usage statistics. Network outages at either destination do not block the
other destination. The public API deduplicates retries by operation ID.
A template absent from the current catalog remains queued for retry without
blocking reports for other templates. A service-wide outage still backs off
delivery to that destination.

Totals measure received successful-copy reports, including source distributions
unless explicitly suppressed. They exclude older clients and disabled collection;
queue refusal, expiry, a crash before capture, and templates withdrawn before
queued delivery can also leave gaps. Reports are anonymous client assertions,
not independently attested downloads, people or subsequent template usage.
The public count endpoint is available for later Templates/website display; this
change does not add a card badge or modify the static catalog publication.
