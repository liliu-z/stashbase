/** Session controls own cancellation, queue advancement, and guarded draft reuse. */
import { modelChoice } from '@/features/agent/domain/model-choice';
import { agentQuestions } from '@/features/agent/domain/question';
import {
  agentSessionIsBusy,
  agentCanChangeAgent,
  agentTurnIsActive,
  type AgentSessionState,
  type AgentSessionAction,
} from '@/features/agent/domain/session';
import type { AgentId } from '@/features/agent/domain/session';

import type { AgentTransport } from './connection';
import type { AgentPromptDispatcher } from './dispatch';
import { planQueue, type AgentPromptLedger } from './prompts';
/** Request controls own cancellation and queue advancement independently of the mounted composer. */
import type { AgentSessionRuntime, AgentSessionRuntimeOptions } from './runtime-contract';

export function createSessionControls({
  state,
  transition,
  disposed,
  dispatcher,
  transport,
  session,
  resetStart,
  isStarted,
  onInterrupt,
  onAccessModeChange,
  onEffortChange,
  onModelChange,
  ledger,
  transientFiles,
}: {
  state(): AgentSessionState;
  transition(action: AgentSessionAction): void;
  disposed(): boolean;
  dispatcher: AgentPromptDispatcher;
  transport: AgentTransport;
  session(): AgentSessionRuntime;
  resetStart(): void;
  isStarted(): boolean;
  onInterrupt(): void;
  onAccessModeChange?: AgentSessionRuntimeOptions['onAccessModeChange'];
  onEffortChange?: AgentSessionRuntimeOptions['onEffortChange'];
  onModelChange?: AgentSessionRuntimeOptions['onModelChange'];
  ledger: AgentPromptLedger;
  transientFiles: Map<string, File>;
}) {
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the reader explicitly clicks "Send now" on a queued message while a
   *  turn is running (e.g. Antigravity / non-steering runtimes), we interrupt
   *  the current turn and dispatch that specific queued message as soon as
   *  cancellation settles — leaving ordinary Stop pausing the queue intact. */
  let pendingSendQueuedId: string | null = null;
  let editingQueued = false;
  const requestInterrupt = (): boolean => {
    const current = state();
    if (
      disposed() ||
      !agentSessionIsBusy(current) ||
      current.delivery === 'stopping' ||
      (current.connection.kind === 'reconnecting' && current.connection.turn !== undefined)
    )
      return false;
    if (!agentTurnIsActive(state().connection)) {
      dispatcher.cancel();
      transport.invalidate();
      transport.close();
      resetStart();
      transition({ kind: 'close', message: null });
      if (!state().nativeSessionId) transition({ kind: 'reset-draft-connection' });
      transition({ kind: 'delivery', value: 'stopped' });
      return true;
    }
    for (const block of state().transcript) {
      if (block.kind === 'tool' && block.status === 'awaiting' && block.permissionId) {
        session().replyPermission(block.id, block.permissionId, false);
      }
    }
    return transport.send({ kind: 'interrupt' }, () => {
      transition({ kind: 'delivery', value: 'stopping' });
      onInterrupt();
      stopTimer = setTimeout(() => {
        if (!disposed() && state().delivery === 'stopping')
          transition({ kind: 'delivery', value: 'unknown' });
      }, 15_000);
    });
  };
  const sendQueued = (id: string): Promise<boolean> => {
    const current = state();
    const target = current.queuedPrompts.find((item) => item.id === id);
    if (
      disposed() ||
      !target ||
      current.delivery === 'unknown' ||
      current.connection.kind === 'retired' ||
      current.connection.kind === 'restoring'
    )
      return Promise.resolve(false);
    if (agentSessionIsBusy(current)) {
      if (current.connection.kind === 'reconnecting' && current.connection.turn !== undefined)
        return Promise.resolve(false);
      pendingSendQueuedId = id;
      if (current.delivery === 'stopping') return Promise.resolve(true);
      const interrupted = requestInterrupt();
      if (!interrupted) {
        pendingSendQueuedId = null;
        return Promise.resolve(false);
      }
      if (!agentSessionIsBusy(state())) {
        pendingSendQueuedId = null;
        return session()
          .sendPrompt(target.text, { queuedId: target.id })
          .then((result) => {
            if (!result.ok) transition({ kind: 'pause-queue', paused: true });
            return result.ok;
          });
      }
      return Promise.resolve(true);
    }
    pendingSendQueuedId = null;
    // Sending one specific queued message never silently unpauses the rest of
    // a paused queue; only explicit Resume (`continueQueue`) clears pause.
    return session()
      .sendPrompt(target.text, { queuedId: target.id })
      .then((result) => {
        if (!result.ok) transition({ kind: 'pause-queue', paused: true });
        return result.ok;
      });
  };
  return {
    replyPermission(
      ...[toolUseId, permissionId, allow, decision]: Parameters<
        AgentSessionRuntime['replyPermission']
      >
    ) {
      if (disposed()) return false;
      const tool = state().transcript.find(
        (block) => block.kind === 'tool' && block.id === toolUseId,
      );
      if (
        tool?.kind !== 'tool' ||
        tool.permissionId !== permissionId ||
        tool.status !== 'awaiting'
      ) {
        return false;
      }
      const answers = decision?.answers ?? null;
      const switchToTurbo = Boolean(allow && decision?.switchToTurbo);
      return transport.send(
        {
          allow,
          always: decision?.always ?? null,
          ...(decision?.scope ? { scope: decision.scope } : {}),
          ...(switchToTurbo ? { switchToTurbo: true } : {}),
          answers,
          id: permissionId,
          kind: 'reply-permission',
        },
        () => {
          const current = state();
          transition({
            allow,
            toolUseId,
            kind: 'reply-permission',
            ...(answers ? { answers } : {}),
            ...(switchToTurbo ? { switchToTurbo: true } : {}),
          });
          if (switchToTurbo) {
            if (current.accessMode !== 'turbo') {
              transition({ mode: 'turbo', kind: 'set-access-mode' });
            }
            onAccessModeChange?.(current.scope, current.agent, 'turbo');
          }
        },
      );
    },
    setAccessMode(
      mode: Parameters<AgentSessionRuntime['setAccessMode']>[0],
      options?: { persist?: boolean },
    ) {
      const current = state();
      const busy = agentSessionIsBusy(current);
      if (disposed() || current.accessMode === mode) return;
      if (busy && mode !== 'turbo') return;
      transition({ mode, kind: 'set-access-mode' });
      if (busy && mode === 'turbo') {
        const awaiting = current.transcript.find(
          (block) =>
            block.kind === 'tool' &&
            block.status === 'awaiting' &&
            block.permissionId &&
            !agentQuestions(block.name, block.input),
        );
        if (awaiting?.kind === 'tool' && awaiting.permissionId) {
          transition({
            allow: true,
            kind: 'reply-permission',
            switchToTurbo: true,
            toolUseId: awaiting.id,
          });
        }
      }
      transport.applyAccessMode(mode);
      if (options?.persist !== false) onAccessModeChange?.(current.scope, current.agent, mode);
    },
    setEffort(effort: Parameters<AgentSessionRuntime['setEffort']>[0]) {
      const current = state();
      if (disposed() || agentSessionIsBusy(current) || current.effort === effort) return;
      if (effort && !modelChoice(current).efforts.includes(effort)) return;
      // Keep the effective reset value in the session so a reconnect during
      // startup also overrides the native thread's old effort. The project
      // preference still clears when the reader chooses Default.
      transition({ effort: modelChoice({ ...current, effort }).effort, kind: 'set-effort' });
      if (isStarted()) transport.open({ resume: current.nativeSessionId ?? undefined });
      onEffortChange?.(current.scope, current.agent, effort);
    },
    requestComposerFocus(requested = true) {
      if (disposed() || state().composerFocusRequested === requested) return;
      transition({ kind: 'request-composer-focus', requested });
    },
    setModel(model: Parameters<AgentSessionRuntime['setModel']>[0]) {
      const current = state();
      if (
        disposed() ||
        agentSessionIsBusy(current) ||
        current.model === model ||
        (model !== null && !current.models.some((entry) => entry.id === model))
      ) {
        return;
      }
      const nextModel = modelChoice({ ...current, model }).model;
      const resetEffort = Boolean(
        current.effort && !nextModel?.supportedEfforts?.includes(current.effort),
      );
      const nextEffort = resetEffort
        ? modelChoice({ ...current, model, effort: null }).effort
        : current.effort;
      transition({ model, kind: 'set-model' });
      if (nextEffort !== current.effort) transition({ effort: nextEffort, kind: 'set-effort' });
      if (nextEffort !== current.effort && isStarted()) {
        transport.open({ resume: current.nativeSessionId ?? undefined });
      } else transport.applyModel(model);
      onModelChange?.(current.scope, current.agent, model);
      if (resetEffort) onEffortChange?.(current.scope, current.agent, null);
    },
    setQueue(queue: Parameters<AgentSessionRuntime['setQueue']>[0]) {
      if (disposed()) return;
      const plan = planQueue(state(), queue);
      transition({ queue: plan.queue, kind: 'set-queue' });
      if (plan.draftTaken) {
        transition({ context: [], kind: 'set-context' });
        transition({ skill: null, kind: 'set-skill' });
      }
    },
    dispose() {
      clearTimeout(stopTimer);
    },
    /** After a turn completes normally, the next queued message goes unless
     *  the queue is paused; stopped and failed turns hold the queue unless the
     *  reader explicitly asked to interrupt and send a queued message now. */
    advanceQueue() {
      const { delivery, queuePaused, queuedPrompts } = state();
      if (pendingSendQueuedId) {
        const targetId = pendingSendQueuedId;
        pendingSendQueuedId = null;
        if (
          (delivery === 'stopped' || delivery === 'completed' || delivery === 'failed') &&
          queuedPrompts.some((item) => item.id === targetId)
        ) {
          queueMicrotask(() => void sendQueued(targetId));
          return;
        }
      }
      if (editingQueued) return;
      if (delivery === 'completed' && !queuePaused)
        queueMicrotask(() => void session().continueQueue());
    },
    setQueueEditing(editing: boolean) {
      if (editingQueued === editing) return;
      editingQueued = editing;
      if (!editing && !disposed() && !agentSessionIsBusy(state())) {
        const { delivery, queuePaused, queuedPrompts } = state();
        if (delivery === 'completed' && !queuePaused && queuedPrompts.length > 0) {
          queueMicrotask(() => void session().continueQueue());
        }
      }
    },
    interrupt() {
      pendingSendQueuedId = null;
      return requestInterrupt();
    },
    continueQueue() {
      const current = state();
      const first = current.queuedPrompts[0];
      if (!first || agentSessionIsBusy(current) || current.connection.kind !== 'live')
        return Promise.resolve(false);
      transition({ kind: 'pause-queue', paused: false });
      return sendQueued(first.id);
    },
    sendQueued,
    confirmOutcome() {
      if (state().delivery !== 'unknown' || agentTurnIsActive(state().connection)) return;
      transition({ kind: 'delivery', value: 'stopped' });
      // Reviewing the uncertain turn is the go-ahead the held queue waited for.
      transition({ kind: 'pause-queue', paused: false });
      void session().continueQueue();
    },
    changeAgent(agent: AgentId) {
      if (disposed() || !agentCanChangeAgent(state())) return false;
      transport.invalidate();
      transport.close();
      resetStart();
      transition({ kind: 'select-agent', agent });
      transition({ kind: 'reset-draft-connection' });
      return true;
    },
    editPrompt(blockId: string) {
      const current = state();
      if (disposed() || agentSessionIsBusy(current) || current.delivery === 'unknown') return false;
      const prompt = current.transcript.find(
        (block) => block.kind === 'user' && block.id === blockId,
      );
      if (prompt?.kind !== 'user') return false;
      if (current.draft || current.context.length || current.skill) {
        transition({
          kind: 'set-context-issue',
          message: 'Keep or send your current draft before reusing a message.',
        });
        return false;
      }
      const turn = ledger.turnFor(blockId);
      transition({ draft: turn?.display ?? prompt.text, kind: 'set-draft' });
      const context = [...(prompt.context ?? [])];
      for (const attachment of prompt.attachments ?? []) {
        if (!context.some((item) => item.kind === 'transient' && item.path === attachment.path))
          context.push({ ...attachment, kind: 'transient' });
      }
      transition({ context, kind: 'set-context' });
      transition({ skill: turn?.skill ?? null, kind: 'set-skill' });
      if (
        prompt.attachments?.length ||
        prompt.context?.some((item) => item.kind === 'transient' && !transientFiles.has(item.path))
      ) {
        transition({
          kind: 'set-context-issue',
          message: 'Historical attachments are unavailable. Reattach them before sending.',
        });
      }
      return true;
    },
    editQueued(id: string, text: string) {
      if (disposed()) return false;
      const current = state();
      const index = current.queuedPrompts.findIndex((item) => item.id === id);
      const prompt = index === -1 ? undefined : current.queuedPrompts[index];
      if (!prompt) return false;
      const nextText = text.trim();
      if (nextText.length === 0 && prompt.context.length === 0 && !prompt.skill) return false;
      if (nextText === prompt.text) return true;
      const nextQueue = [...current.queuedPrompts];
      nextQueue[index] = { ...prompt, text: nextText };
      transition({ kind: 'set-queue', queue: nextQueue });
      return true;
    },
  };
}
