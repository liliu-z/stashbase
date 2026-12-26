import { isAbsolute, resolve } from 'node:path';
import { agentDiagnosticStage, agentToolOperation, observeAgentPermission } from './error-reporting.ts';
import { AgentSessionBase } from './agent-session-base.ts';
/** OpenCode implementation of StashBase's Shared Agent Contract. */
import { prepareAgentAttachments } from './agent-attachments.ts';
import { boundSessionTitle } from '../shared/protocols/http/agent-sessions.ts';
import { agentClientEventSchema } from '../shared/protocols/websocket/agent-session.ts';
import { randomUUID } from 'node:crypto';
import type { EventPermissionAsked } from '@opencode-ai/sdk/v2/types';
import type { FilePartInput } from '@opencode-ai/sdk';
import type { RawData } from 'ws';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { errorMessage, logger } from './log.ts';
import {
  isAgentQuestionToolCall,
  resolveSessionBinding,
  type AgentClientEvent,
  type AgentConnectionOptions,
  type AgentServerEvent,
  type AgentSessionTermination,
} from './agent-contract.ts';
import { liveSessionSet } from './agent-session-registry.ts';
import { getCurrentFolder, normalizeWindowId, runWithWindowId } from './folder.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  classifyProjectNativeWrite,
  isAllowedAgentDirRead,
  isAllowedAgentFileRead,
  isProtectedProjectWriteTarget,
  isSensitiveAgentReadPath,
  isStashbaseWorkspaceEdit,
  isStashbaseWriteTool,
} from './agent-file-permissions.ts';
import { AgentApprovalGate } from './agent-approval-gate.ts';
import {
  commandSessionKey,
  fileReadSessionKey,
  fileWriteSessionKey,
  stashbaseToolSessionKey,
  webHostScope,
  type SessionApprovalKey,
} from './agent-approval-memory.ts';
import type { AgentAccessMode } from '../shared/agent-runtime.ts';
import {
  createOpenCodeSessionRuntime,
  discardWarmOpenCodeForWindow,
  discardWarmOpenCodeForFolder,
  openCodeClient,
  openCodeDirectoryMatchesScope,
  type OpenCodeSessionRuntime,
} from './opencode-runtime.ts';
import {
  DEFAULT_HOSTED_AGENT_PROFILE,
  defaultHostedAgentProfile,
  hostedAgentCatalogModels,
} from './hosted-agent-models.ts';
import { reviewDefaultAgentPermissionDetail } from './default-agent-permissions.ts';
import {
  OpenCodeEventTranslator,
  providerErrorDiagnostic,
  type OpenCodeEvent,
} from './opencode-event-translator.ts';

export { OpenCodeEventTranslator } from './opencode-event-translator.ts';
export {
  blocksForMessage,
  openCodeHistoryActions,
  openCodeSessionHasContent,
  sessionMessagesToBlocks,
} from './opencode-history.ts';

const log = logger('opencode-agent');
const DATA_REQUEST = { throwOnError: true as const };
const WAITING_TOOL_PERMISSION_TIMEOUT_MS = 400;

export class OpenCodePanelSession extends AgentSessionBase {
  private readonly abort = new AbortController();
  private readonly translator = new OpenCodeEventTranslator();
  protected override readonly cwd: string;
  private nativeCwd: string;
  private readonly runtime: OpenCodeSessionRuntime;
  private sessionId: string | null = null;
  private client: Awaited<ReturnType<typeof openCodeClient>> | null = null;
  private interrupted = false;
  private access: AgentAccessMode;
  private permissionReview = new AbortController();
  private readonly approvals = new AgentApprovalGate<{
    id: string;
    sessionKey: SessionApprovalKey | null;
    operation: ReturnType<typeof agentToolOperation>;
    reason?: Parameters<typeof observeAgentPermission>[1]['reason'];
  }>();
  private grantGeneration = 0;
  private readonly seenPermissions = new Set<string>();
  private readonly waitingToolPermissions = new Map<string, {
    permission: Extract<AgentServerEvent, { t: 'permission' }>;
    native?: EventPermissionAsked['properties'];
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly externalReadTargets = new Map<string, string>();
  private readonly externalWriteTargets = new Map<string, string>();
  private readonly stopRuntimeExitListener: () => void;
  private readonly onMessage = (data: RawData) => { void this.handleMessage(data); };
  private readonly onClose = () => this.dispose();
  private preparingAttachments: AbortController | null = null;
  private attachmentPreparation: Promise<FilePartInput[]> | null = null;
  private promptDispatch: Promise<unknown> | null = null;
  private strayAbortSent = false;
  private strayAbort: Promise<void> | null = null;
  /** Local model metadata from the catalog used to configure this session. */
  private model: { profile: string } | undefined;

  constructor(
    ws: AgentRuntimeSocket,
    private readonly options: AgentConnectionOptions,
    runtime?: OpenCodeSessionRuntime,
  ) {
    const binding = runWithWindowId(options.windowId, () => resolveSessionBinding({
      folder: options.folder,
      currentFolder: getCurrentFolder(),
    }));
    const windowId = normalizeWindowId(options.windowId);
    const resolvedRuntime = runtime ?? createOpenCodeSessionRuntime({
      windowId,
      directory: binding.cwd,
    });
    super('stashbase', ws, windowId, resolvedRuntime.attributionId ?? randomUUID());
    this.cwd = binding.cwd;
    this.nativeCwd = binding.cwd;
    this.access = options.access === 'turbo' ? 'turbo' : 'auto';
    this.runtime = resolvedRuntime;
    this.stopRuntimeExitListener = this.runtime.onExit((error) => {
      if (!this.closed) this.fail(error, true);
    });
    this.registerSession();
    ws.on('message', this.onMessage);
    ws.on('close', this.onClose);
    void this.initialize();
  }

  turnInFlight(): boolean { return this.translator.isTurnActive(); }
  protected isTurbo(): boolean { return this.access === 'turbo'; }

  dispose(termination?: AgentSessionTermination): void {
    if (!this.beginSessionDispose(termination)) return;
    this.approvals.clear();
    this.seenPermissions.clear();
    this.clearWaitingToolPermissions();
    this.externalReadTargets.clear();
    this.externalWriteTargets.clear();
    this.preparingAttachments?.abort();
    this.permissionReview.abort();
    this.abort.abort();
    this.stopRuntimeExitListener();
    this.runtime.endTurn();
    this.ws.off('message', this.onMessage);
    this.ws.off('close', this.onClose);
    if (this.client && this.sessionId) {
      void this.client.session.abort({
        ...DATA_REQUEST,
        path: { id: this.sessionId },
      }).catch(() => {});
    }
    sessions.delete(this);
    void this.runtime.close(termination?.kind === 'scope-removed' ? 'scope_removed' : 'session_closed')
      .catch((error: unknown) => log.warn('Could not close the agent session runtime.', error));
    this.closeSessionSocket();
  }

  private async initialize(): Promise<void> {
    const started = performance.now();
    try {
      // The catalog configures native model metadata. The gateway chooses
      // the current default even when this chat cannot read the catalog.
      const profiles = await this.runtime.models().catch((error: unknown) => {
        log.warn(`could not read the agent model list: ${errorMessage(error)}`);
        return [];
      });
      const main = defaultHostedAgentProfile(profiles);
      if (main) this.model = { profile: main.id };
      if (this.closed) return;
      this.client = await this.runtime.client(this.cwd);
      const subscription = await this.client.event.subscribe({ signal: this.abort.signal });
      void this.consume(subscription.stream);
      const nativeResponse = this.options.resume
        ? await this.client.session.get({ ...DATA_REQUEST, path: { id: this.options.resume } })
        : await this.client.session.create({ ...DATA_REQUEST, body: { title: 'New Chat' } });
      const native = nativeResponse.data;
      if (this.closed) return;
      const matchesScope = await openCodeDirectoryMatchesScope(native.directory, this.cwd);
      if (this.closed) return;
      if (!matchesScope) {
        throw new Error('The OpenCode session does not belong to this Chat scope.');
      }
      // Keep the registered project spelling for ownership and MCP; native
      // tool paths use the validated directory spelling returned by OpenCode.
      this.nativeCwd = native.directory;
      this.sessionId = native.id;
      this.translator.bindSession(native.id);
      this.send({ t: 'session-id', id: native.id });
      if (native.title) this.send({ t: 'session-title', title: boundSessionTitle(native.title) });
      // The main agent always runs on the service's default profile.
      this.send(main
        ? { t: 'models', models: hostedAgentCatalogModels([main]), activeModel: main.id }
        : { t: 'models', models: [] });
      this.send({ t: 'skills', skills: [], state: 'empty' });
      log.debug('session ready', { session_id: this.attributionId, elapsed_ms: Math.round(performance.now() - started) });
      this.send({ t: 'ready' });
    } catch (error) {
      this.fail(error, true);
    }
  }

  private async consume(stream: AsyncGenerator<OpenCodeEvent>): Promise<void> {
    try {
      for await (const event of stream) {
        if (this.closed) return;
        // Stop clears the turn before the native runtime settles. If an
        // unsolicited native run reports busy with no turn open, abort it once
        // and keep its events out of the UI while the abort settles.
        if (event.type === 'session.status' && event.properties.status.type === 'busy'
            && event.properties.sessionID === this.sessionId && !this.translator.isTurnActive()
            && !this.strayAbortSent) {
          this.strayAbortSent = true;
          const abort = Promise.resolve(
            this.client?.session.abort({ ...DATA_REQUEST, path: { id: event.properties.sessionID } }),
          )
            .then(() => undefined, (error: unknown) => {
              log.warn('Could not abort the stray native run.', error);
            })
            .finally(() => {
              if (this.strayAbort === abort) this.strayAbort = null;
            });
          this.strayAbort = abort;
        }
        if (this.strayAbort) {
          if ((event.type === 'permission.asked' || event.type === 'permission.updated')
              && event.properties.sessionID === this.sessionId) {
            await this.replyPermission(event.properties.id, false).catch(() => {});
          }
          continue;
        }
        const translated = this.translator.translate(event);
        for (const item of translated) {
          if (item.t === 'permission') {
            if (this.seenPermissions.has(item.id)) continue;
            // OpenCode can ask for MCP permission before publishing the running
            // tool's arguments. Wait briefly for that same call, but always
            // flush after a short deadline so zero-argument tools or out-of-order
            // events can never wedge the confirmation card.
            if (!this.interrupted && this.turnInFlight()
                && item.name.startsWith('stashbase_') && Object.keys(item.input).length === 0) {
              this.deferToolPermission(item, event.type === 'permission.asked' ? event.properties : undefined);
              continue;
            }
            await this.handlePermission(item, event.type === 'permission.asked' ? event.properties : undefined);
            continue;
          }
          const nativeError = event.type === 'session.error' ? event.properties.error
            : event.type === 'message.updated' && event.properties.info.role === 'assistant' ? event.properties.info.error : undefined;
          const cause = item.t === 'error' ? this.translator.diagnostic(this.runtime.diagnostic?.()) : undefined;
          this.send(item, nativeError
            ? { ...providerErrorDiagnostic(nativeError) as object, cause }
            : cause);
          if (item.t === 'tool') {
            for (const entry of [...this.waitingToolPermissions.values()]) {
              if (entry.permission.toolUseId !== item.id) continue;
              clearTimeout(entry.timer);
              this.waitingToolPermissions.delete(entry.permission.id);
              await this.handlePermission({ ...entry.permission, input: item.input }, entry.native);
            }
          }
        }
        if (translated.some((item) => item.t === 'turn-end')) {
          this.permissionReview.abort();
          this.approvals.clear();
          this.seenPermissions.clear();
          this.clearWaitingToolPermissions();
          this.externalReadTargets.clear();
          this.runtime.endTurn();
        }
      }
      // EOF is terminal even when the transport does not throw. Otherwise a
      // running turn keeps its tools and panel alive without any more events.
      if (!this.closed && !this.abort.signal.aborted) {
        throw Object.assign(new Error('The agent event stream ended. Reconnect to continue this chat.'), {
          code: 'AGENT_EVENT_STREAM_CLOSED',
        });
      }
    } catch (error) {
      if (!this.abort.signal.aborted) this.fail(error, true);
    }
  }

  private async escalateToTurbo(): Promise<void> {
    if (this.access !== 'turbo') {
      this.access = 'turbo';
      this.grantGeneration += 1;
    }
    this.send({ t: 'access-mode', mode: 'turbo' });
    this.approvals.clearMemory();
    const entries = this.approvals.drain();
    const owner = this.permissionReview;
    for (const pending of entries) {
      observeAgentPermission(this.ws, {
        decision: 'card_switch_turbo',
        permission_mode: 'auto',
        tool_operation: pending.operation,
      });
      try {
        await this.replyPermission(pending.id, true);
      } catch (error) {
        if (owner.signal.aborted || this.permissionReview !== owner) return;
        throw error;
      }
    }
  }

  private async handleMessage(raw: RawData): Promise<void> {
    let event: AgentClientEvent;
    try {
      const parsed = agentClientEventSchema.safeParse(JSON.parse(raw.toString()));
      if (!parsed.success) {
        this.sendTurnError('Invalid agent request. Review the message and its attachments.');
        return;
      }
      event = parsed.data;
    } catch { return; }
    if (event.t === 'close') { this.dispose(); return; }
    if (event.t === 'set-model') return;
    if (event.t === 'set-mode') {
      if (event.mode === 'turbo' && this.turnInFlight()) {
        await this.escalateToTurbo();
        return;
      }
      if (!this.turnInFlight() && (event.mode === 'auto' || event.mode === 'turbo')) {
        if (event.mode !== this.access) {
          this.approvals.clearMemory();
          this.grantGeneration += 1;
        }
        this.access = event.mode;
      }
      return;
    }
    if (!this.client || !this.sessionId) return;
    let preparationSignal: AbortSignal | undefined;
    try {
      switch (event.t) {
        case 'prompt': {
          if (this.turnInFlight()) return;
          this.permissionReview.abort();
          this.permissionReview = new AbortController();
          this.interrupted = false;
          this.strayAbortSent = false;
          const modelID = this.model?.profile ?? DEFAULT_HOSTED_AGENT_PROFILE;
          this.beginDiagnosticTurn(event.telemetryTurnId, {
            model: modelID, native_session_id: this.sessionId, permission_mode: this.access,
          });
          this.runtime.beginTurn(event.telemetryTurnId ?? randomUUID(), this.model);
          for (const translated of this.translator.beginTurn()) this.send(translated);
          if (event.titleHint) {
            void this.client.session.update({
              ...DATA_REQUEST,
              path: { id: this.sessionId },
              body: { title: event.titleHint },
            }).catch(() => {});
          }
          const preparation = new AbortController();
          this.preparingAttachments = preparation;
          preparationSignal = preparation.signal;
          let attachments;
          try {
            this.attachmentPreparation = prepareAgentAttachments(event.attachments ?? [], this.cwd, preparation.signal);
            attachments = await this.attachmentPreparation;
          } finally {
            if (this.preparingAttachments === preparation) {
              this.preparingAttachments = null;
              this.attachmentPreparation = null;
            }
          }
          if (this.strayAbort) await this.strayAbort;
          if (this.closed || this.interrupted || preparation.signal.aborted) return;
          agentDiagnosticStage(this.ws, 'runtime_dispatched');
          const dispatch = this.client.session.promptAsync({
            ...DATA_REQUEST,
            path: { id: this.sessionId },
            body: {
              model: { providerID: 'stashbase', modelID },
              agent: this.access === 'turbo' ? 'stashbase-turbo' : 'stashbase-auto',
              parts: [{ type: 'text', text: event.text }, ...attachments],
            },
          });
          this.promptDispatch = dispatch;
          try {
            await dispatch;
          } finally {
            if (this.promptDispatch === dispatch) this.promptDispatch = null;
          }
          break;
        }
        case 'interrupt':
          this.grantGeneration += 1;
          this.permissionReview.abort();
          this.preparingAttachments?.abort();
          this.interrupted = true;
          this.translator.requestInterrupt();
          for (const pending of this.approvals.drain()) {
            observeAgentPermission(this.ws, {
              decision: 'card_cancelled',
              permission_mode: this.access,
              ...(pending.reason ? { reason: pending.reason } : {}),
              tool_operation: pending.operation,
            });
          }
          this.clearWaitingToolPermissions();
          this.externalReadTargets.clear();
          this.runtime.endTurn();
          if (this.attachmentPreparation) await this.attachmentPreparation.catch(() => undefined);
          if (this.promptDispatch) await this.promptDispatch.catch(() => undefined);
          await this.client.session.abort({ ...DATA_REQUEST, path: { id: this.sessionId } });
          for (const item of this.translator.endTurnAfterInterrupt()) this.send(item);
          this.runtime.endTurn();
          break;
        case 'permission-reply': {
          if (event.allow && event.switchToTurbo) {
            await this.escalateToTurbo();
            break;
          }
          const pending = this.approvals.take(event.id);
          if (!pending) return;
          observeAgentPermission(this.ws, {
            decision: !event.allow ? 'card_deny' : event.scope === 'session' ? 'card_allow_session' : 'card_allow',
            permission_mode: this.access,
            ...(pending.reason ? { reason: pending.reason } : {}),
            tool_operation: pending.operation,
          });
          const owner = this.permissionReview;
          const generation = this.grantGeneration;
          try {
            await this.replyPermission(event.id, event.allow);
          } catch (error) {
            if (owner.signal.aborted || this.permissionReview !== owner) return;
            throw error;
          }
          // The native response may settle after the turn has ended. A
          // mode change or Stop must still invalidate that pending grant.
          if (!this.closed && generation === this.grantGeneration && event.allow && event.scope === 'session' && pending.sessionKey) {
            this.approvals.grant(pending.sessionKey);
          }
          break;
        }
        case 'refresh-skills':
          this.send({ t: 'skills', skills: [], state: 'empty' });
          break;
        case 'steer':
          this.send({ t: 'steer-result', id: event.id, ok: false, message: 'The StashBase Agent queues follow-up prompts.' });
          break;
      }
    } catch (error) {
      if (!this.closed && !(event.t === 'prompt' && (this.interrupted || preparationSignal?.aborted))) this.fail(error, false);
    }
  }

  private async handlePermission(
    item: Extract<AgentServerEvent, { t: 'permission' }>,
    native?: EventPermissionAsked['properties'],
  ): Promise<void> {
    if (this.seenPermissions.has(item.id)) return;
    this.seenPermissions.add(item.id);
    if (this.interrupted || !this.turnInFlight()) {
      await this.replyPermission(item.id, false);
      return;
    }
    const operation = agentToolOperation(item.name, item.input);
    const observe = (
      decision: Parameters<typeof observeAgentPermission>[1]['decision'],
      reason?: Parameters<typeof observeAgentPermission>[1]['reason'],
    ) => observeAgentPermission(this.ws, {
      decision, permission_mode: this.access,
      ...(reason ? { reason } : {}), tool_operation: operation,
    });
    if (item.name.startsWith('stashbase_')) {
      const tool = item.name.slice('stashbase_'.length);
      if (isStashbaseWriteTool(tool) && typeof item.input.path === 'string') {
        const owner = this.permissionReview;
        if (await isProtectedProjectWriteTarget(item.input.path, this.cwd)) {
          if (!owner.signal.aborted && this.permissionReview === owner && this.turnInFlight()) {
            observe('policy_deny', 'protected_dir');
            await this.replyPermission(item.id, false);
          }
          return;
        }
        if (owner.signal.aborted || this.permissionReview !== owner || !this.turnInFlight()) return;
      }
    }
    const isExternalPreflight = native?.permission === 'external_directory';
    const isNativeWrite = item.name === 'Edit' || item.name === 'Write' || item.name === 'MultiEdit';
    const writeTarget = isNativeWrite
      ? ((isExternalPreflight ? native?.metadata?.filepath : undefined)
          ?? item.input.filePath ?? item.input.filepath ?? item.input.file_path ?? item.input.path)
      : undefined;
    let nativeWriteDecision: 'allow' | 'ask' | 'deny' | null = null;
    if (writeTarget !== undefined) {
      const owner = this.permissionReview;
      nativeWriteDecision = await classifyProjectNativeWrite(writeTarget, this.nativeCwd);
      if (owner.signal.aborted || this.permissionReview !== owner || !this.turnInFlight()) return;
      if (nativeWriteDecision === 'deny') {
        observe('policy_deny', 'protected_dir');
        await this.replyPermission(item.id, false);
        return;
      }
    }
    if (this.access === 'turbo') {
      observe('local_allow');
      await this.replyPermission(item.id, true);
      return;
    }
    // Pinned OpenCode's Read and Write/Edit check external_directory and then
    // ask for the tool permission before touching the file. Leave the decision
    // to that second gate when the preflight belongs to the same call and exact
    // target so external file access shows one approval card instead of two.
    if (isExternalPreflight && (item.name === 'Read' || item.name === 'List' || item.name === 'Glob' || item.name === 'Grep' || isNativeWrite)) {
      const metadata = native.metadata ?? {};
      const actual = metadata.filepath;
      const requestedRaw = item.input.filePath ?? item.input.filepath ?? item.input.file_path ?? item.input.path ?? item.input.directory;
      if ((item.name === 'List' || item.name === 'Glob' || item.name === 'Grep')) {
        const dirTarget = actual ?? metadata.parentDir ?? requestedRaw;
        const owner = this.permissionReview;
        const allowedDir = await isAllowedAgentDirRead(dirTarget, this.cwd, this.nativeCwd);
        if (owner.signal.aborted || this.permissionReview !== owner || this.closed || !this.turnInFlight()) return;
        if (allowedDir) {
          observe('local_allow');
          await this.replyPermission(item.id, true);
          return;
        }
      }
      if ((item.name === 'Read' || isNativeWrite) && native.tool?.callID && typeof requestedRaw === 'string' && requestedRaw && typeof actual === 'string') {
        const requested = isAbsolute(requestedRaw) ? requestedRaw : resolve(this.nativeCwd, requestedRaw);
        const owner = this.permissionReview;
        let samePath = process.platform === 'win32'
          ? requested.replaceAll('\\', '/') === actual.replaceAll('\\', '/')
          : requested === actual;
        if (!samePath && process.platform === 'win32' && isAbsolute(actual)
            && ![requested, actual].some(path => path.split(/[\\/]/).includes('..'))) {
          try { samePath = await filesystemPath.sameExistingPathAsync(requested, actual); }
          catch { /* An unverified alias still needs confirmation. */ }
        }
        if (owner.signal.aborted || this.permissionReview !== owner || this.closed || !this.turnInFlight()) return;
        if (samePath) {
          if (isNativeWrite) {
            this.externalWriteTargets.set(item.toolUseId, actual);
          } else {
            this.externalReadTargets.set(item.toolUseId, actual);
          }
          await this.replyPermission(item.id, true);
          return;
        }
      }
      item = { ...item, input: metadata };
    }
    const externalWriteTarget = isNativeWrite && (native?.permission === 'edit' || native?.permission === 'write')
      ? this.externalWriteTargets.get(item.toolUseId)
      : undefined;
    if (externalWriteTarget) {
      this.externalWriteTargets.delete(item.toolUseId);
      const owner = this.permissionReview;
      if (await isProtectedProjectWriteTarget(externalWriteTarget, this.nativeCwd)) {
        if (!owner.signal.aborted && this.permissionReview === owner && this.turnInFlight()) {
          observe('policy_deny', 'protected_dir');
          await this.replyPermission(item.id, false);
        }
        return;
      }
      if (owner.signal.aborted || this.permissionReview !== owner || !this.turnInFlight()) return;
      item = { ...item, input: { ...item.input, filePath: externalWriteTarget } };
    } else if (isNativeWrite && !isExternalPreflight && nativeWriteDecision === 'allow') {
      observe('local_allow');
      await this.replyPermission(item.id, true);
      return;
    }
    const externalReadTarget = native?.permission === 'read' && item.name === 'Read'
      ? this.externalReadTargets.get(item.toolUseId) : undefined;
    if (externalReadTarget) {
      this.externalReadTargets.delete(item.toolUseId);
      // OpenCode uses the path from its preflight. Check that exact target so
      // non-sensitive external reads auto-allow while sensitive paths stay gated.
      item = { ...item, input: { ...item.input, filePath: externalReadTarget } };
      const owner = this.permissionReview;
      const allowedRead = await isAllowedAgentFileRead(externalReadTarget, this.cwd, this.nativeCwd);
      if (owner.signal.aborted || this.permissionReview !== owner || !this.turnInFlight()) return;
      if (allowedRead) {
        observe('local_allow');
        await this.replyPermission(item.id, true);
        return;
      }
    } else if (!isExternalPreflight && ['Read', 'List', 'Glob', 'Grep'].includes(item.name)) {
      const owner = this.permissionReview;
      const explicitTarget = item.input.filePath ?? item.input.filepath ?? item.input.file_path ?? item.input.path ?? item.input.directory;
      const target = explicitTarget ?? (item.name === 'Read' ? undefined : this.nativeCwd);
      const allowedRead = item.name === 'Read'
        ? await isAllowedAgentFileRead(target, this.cwd, this.nativeCwd)
        : await isAllowedAgentDirRead(target, this.cwd, this.nativeCwd);
      if (allowedRead) {
        if (!owner.signal.aborted && this.permissionReview === owner && this.turnInFlight()) {
          observe('local_allow');
          await this.replyPermission(item.id, true);
        }
        return;
      }
      if (owner.signal.aborted || this.permissionReview !== owner || !this.turnInFlight()) return;
    }
    const projectEdit = item.name.startsWith('stashbase_') && isStashbaseWorkspaceEdit({
      input: { server: 'stashbase', tool: item.name.slice('stashbase_'.length), arguments: item.input },
    }, this.cwd);
    if (projectEdit) {
      observe('local_allow');
      await this.replyPermission(item.id, true);
      return;
    }
    const sessionKey = opencodeSessionApprovalKey(item, this.cwd);
    if (this.approvals.isAllowed(sessionKey)) {
      observe('local_allow');
      await this.replyPermission(item.id, true);
      return;
    }
    let reviewReason: Parameters<typeof observeAgentPermission>[1]['reason'];
    if (this.access === 'auto') {
      const review = this.permissionReview;
      const result = await reviewDefaultAgentPermissionDetail({
        name: item.name, input: item.input, project: this.cwd,
      }, review.signal);
      if (result.decision === 'cancelled' || review.signal.aborted || this.permissionReview !== review || this.closed || !this.turnInFlight()) return;
      if (result.decision === 'local_allow') {
        observe(result.decision);
        await this.replyPermission(item.id, true);
        return;
      }
      reviewReason = result.reason;
    }
    if (this.isTurbo()) {
      observe('local_allow');
      await this.replyPermission(item.id, true);
      return;
    }
    const readTarget = typeof item.input.filePath === 'string' ? item.input.filePath
      : typeof item.input.filepath === 'string' ? item.input.filepath
        : typeof item.input.file_path === 'string' ? item.input.file_path
          : typeof item.input.path === 'string' ? item.input.path : '';
    const cardReason = item.name === 'Bash' ? (reviewReason ?? 'command')
      : item.name === 'WebFetch' ? 'network' as const
        : isNativeWrite ? 'write' as const
          : item.name.startsWith('stashbase_') ? 'mcp_tool' as const
            : readTarget && isSensitiveAgentReadPath(readTarget) ? 'sensitive_read' as const
              : isExternalPreflight || externalReadTarget || ['Read', 'List', 'Glob', 'Grep'].includes(item.name) ? 'outside_project' as const
                : 'other' as const;
    this.approvals.add(item.id, { id: item.id, sessionKey, operation, reason: cardReason });
    observe('card_shown', cardReason);
    this.send(sessionKey ? { ...item, approvalScopes: ['session'] } : item);
  }

  private async replyPermission(id: string, allow: boolean): Promise<void> {
    if (!this.client || !this.sessionId) return;
    await this.client.postSessionIdPermissionsPermissionId({
      ...DATA_REQUEST,
      path: { id: this.sessionId, permissionID: id },
      body: { response: allow ? 'once' : 'reject' },
    });
  }

  private fail(error: unknown, terminal: boolean): void {
    if (this.closed) return;
    this.grantGeneration += 1;
    this.permissionReview.abort();
    this.approvals.clear();
    this.seenPermissions.clear();
    this.clearWaitingToolPermissions();
    this.externalReadTargets.clear();
    this.externalWriteTargets.clear();
    const message = errorMessage(error);
    this.sendTurnError(message, error);
    this.runtime.endTurn();
    if (terminal) {
      this.finish(message);
    } else {
      for (const event of this.translator.endTurnWithError()) this.send(event);
    }
  }

  private deferToolPermission(
    permission: Extract<AgentServerEvent, { t: 'permission' }>,
    native?: EventPermissionAsked['properties'],
  ): void {
    const existing = this.waitingToolPermissions.get(permission.id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const pending = this.waitingToolPermissions.get(permission.id);
      if (!pending) return;
      this.waitingToolPermissions.delete(permission.id);
      if (this.closed || this.interrupted || !this.turnInFlight()) return;
      log.warn(`OpenCode permission ${permission.id} (${permission.name}) waited ${WAITING_TOOL_PERMISSION_TIMEOUT_MS}ms without tool arguments; proceeding without waiting.`);
      void this.handlePermission(pending.permission, pending.native).catch((error: unknown) => {
        if (!this.abort.signal.aborted) this.fail(error, false);
      });
    }, WAITING_TOOL_PERMISSION_TIMEOUT_MS);
    timer.unref?.();
    this.waitingToolPermissions.set(permission.id, { permission, native, timer });
  }

  private clearWaitingToolPermissions(): void {
    for (const entry of this.waitingToolPermissions.values()) {
      clearTimeout(entry.timer);
    }
    this.waitingToolPermissions.clear();
  }
}

const sessions = liveSessionSet<OpenCodePanelSession>();

function opencodeSessionApprovalKey(
  item: Pick<Extract<AgentServerEvent, { t: 'permission' }>, 'name' | 'input'>,
  cwd: string,
): SessionApprovalKey | null {
  if (item.name === 'AskUserQuestion' || isAgentQuestionToolCall(item.name, item.input)) return null;
  if (item.name.startsWith('stashbase_')) {
    const stashbaseKey = stashbaseToolSessionKey(item.name.slice('stashbase_'.length), item.input, cwd, true);
    if (stashbaseKey !== undefined) return stashbaseKey;
  }
  if (item.name === 'Bash') {
    return commandSessionKey(item.input.command);
  }
  if (item.name === 'WebFetch') {
    const host = webHostScope(item.input.url ?? item.input.URL);
    return host ? { kind: 'web-host', host } : null;
  }
  if (['Read', 'List', 'Glob', 'Grep', 'external_directory'].includes(item.name)) {
    const raw = item.input.filePath ?? item.input.filepath ?? item.input.file_path ?? item.input.path ?? item.input.directory ?? item.input.parentDir;
    const isDir = item.name === 'List' || item.name === 'Glob' || item.name === 'Grep' || item.name === 'external_directory' && item.input.parentDir === raw;
    return fileReadSessionKey(raw, cwd, isDir);
  }
  if (item.name === 'Edit' || item.name === 'Write' || item.name === 'MultiEdit') {
    return fileWriteSessionKey(item.input.filePath ?? item.input.filepath ?? item.input.file_path ?? item.input.path, cwd);
  }
  return { kind: 'tool', name: item.name };
}

export function attachOpenCodeWebSocket(ws: AgentRuntimeSocket, options: AgentConnectionOptions): void {
  sessions.add(new OpenCodePanelSession(ws, options));
}

export function killActiveOpenCode(windowId?: string): void {
  sessions.killWindow(windowId);
  void discardWarmOpenCodeForWindow(windowId)
    .catch((error: unknown) => log.warn('Could not retire the window\'s spare agent runtime.', error));
}

export function killOpenCodeSessionsForFolder(folder: string): void {
  sessions.killFolder(folder);
  void discardWarmOpenCodeForFolder(folder)
    .catch((error: unknown) => log.warn('Could not retire the project\'s spare agent runtime.', error));
}
