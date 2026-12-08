/** The reducer and selectors keep transport state separate from turn outcomes.
 * Transcript work belongs to session-transcript; one exhaustive switch owns
 * the connection, composer, catalog and project scope. */
import { supportedEffort } from './model-choice';
import {
  agentActiveTurn,
  agentTurnIsActive,
  skillCatalogOf,
  agentSkills,
} from './session-selectors';
export {
  agentReconnectAttempt,
  agentTurnIsActive,
  agentCanSend,
  agentComposerAccepts,
  agentSessionPhase,
  agentSkills,
  agentSessionIsUnstarted,
  agentCanChangeAgent,
  agentSessionIsBlank,
  agentScopesEqual,
  scopeForWindowFolder,
  agentScopeKey,
  scopeLabel,
  agentWorkStatus,
  agentSessionIsBusy,
} from './session-selectors';
import {
  type AgentActiveTurn,
  type AgentComposerDraft,
  type AgentConnection,
  type AgentSessionAction,
  type AgentSessionState,
} from './session-state';
import {
  appendBlock,
  appendStreamingBlock,
  appendToolOutput,
  finishTool,
  recordFileChange,
  recordTurnChanges,
  replyToolPermission,
  requestToolPermission,
  settleErrorBlock,
  settlePendingTools,
  stampClosingReply,
  startTool,
} from './session-transcript';

export {
  createAgentSessionState,
  UNTITLED_CHAT_TITLE,
  type AgentConnection,
  type AgentId,
  type AgentQueuedPrompt,
  type AgentScope,
  type AgentSessionAction,
  type AgentSessionEvent,
  type AgentSessionPhase,
  type AgentSessionState,
  type AgentSkillCatalog,
} from './session-state';

import { boundedQueue, retireQueue, returnSteers, transitionFollowUp } from './session-follow-ups';
import type { AgentTranscriptBlock } from './session-transcript';

export {
  agentTurnFailureIsRetryable,
  latestUserBlock,
  type AgentTranscriptBlock,
  type AgentTurnChangedFile,
} from './session-transcript';

/** Moves the turn inside a live connection. Any other connection has no turn
 *  to move, so turn actions arriving late are ignored rather than forging a
 *  live state the transport is not in. */
function withTurn(connection: AgentConnection, turn: AgentActiveTurn | null): AgentConnection {
  return connection.kind === 'live' ? { kind: 'live', turn } : connection;
}

export function transitionAgentSession(
  state: AgentSessionState,
  action: AgentSessionAction,
): AgentSessionState {
  switch (action.kind) {
    case 'connect':
      return {
        ...state,
        ...returnSteers(state),
        queuePaused: state.queuePaused || agentTurnIsActive(state.connection),
        delivery: agentTurnIsActive(state.connection) ? 'unknown' : state.delivery,
        connection: { attempt: action.attempt, kind: 'connecting' },
      };
    case 'schedule-reconnect': {
      const next = {
        ...state,
        preparingPrompt: null,
        ...returnSteers(state),
        queuePaused: true,
        delivery: agentTurnIsActive(state.connection)
          ? ('unknown' as const)
          : state.delivery === 'preparing'
            ? ('failed' as const)
            : state.delivery,
        connection: { attempt: action.attempt, kind: 'reconnecting' as const },
      };
      return state.preparingDraft ? restoreClearedDraft(next, state.preparingDraft) : next;
    }
    case 'ready':
      return { ...state, connection: { kind: 'live', turn: null } };
    case 'schedule-reattach': {
      const turn = agentActiveTurn(state.connection);
      return { ...state, connection: { kind: 'reconnecting', attempt: action.attempt, turn } };
    }
    case 'reattached':
      return { ...state, connection: { kind: 'live', turn: agentActiveTurn(state.connection) } };
    case 'identified':
      return { ...state, nativeSessionId: action.id };
    case 'rename':
      return { ...state, title: action.title.trim() || state.title, titleEdited: true };
    case 'titled':
      return state.titleEdited || /^(new chat|untitled)$/i.test(action.title.trim())
        ? state
        : { ...state, title: action.title.trim() || state.title };
    case 'delivery':
      return {
        ...state,
        delivery: action.value,
        preparingPrompt: action.value === 'preparing' ? (action.prompt ?? null) : null,
        // A send that reached `delivery` is no longer holding a composer
        // snapshot; only the clear action may leave one available to restore.
        preparingDraft: null,
      };
    case 'clear-draft-for-send':
      return {
        ...state,
        delivery: 'preparing',
        preparingPrompt: action.prompt,
        preparingDraft: action.draft,
        context: [],
        contextIssue: null,
        draft: '',
        skill: null,
      };
    case 'restore-preparing-draft':
      return state.preparingDraft
        ? restoreClearedDraft(state, state.preparingDraft)
        : state;
    case 'pause-queue':
      return { ...state, queuePaused: action.paused };
    case 'reset-draft-connection': {
      const next = {
        ...state,
        connection: { kind: 'draft' as const },
        delivery: 'idle' as const,
        preparingPrompt: null,
      };
      return state.preparingDraft ? restoreClearedDraft(next, state.preparingDraft) : next;
    }
    case 'select-agent':
      return {
        ...state,
        agent: action.agent,
        // An Agent never seen in this chat starts at Auto and settles on what
        // its runtime honors.
        accessMode: state.accessModes[action.agent] ?? 'auto',
        accessModes: { ...state.accessModes, [state.agent]: state.accessMode },
        nativeSessionId: null,
        models: [],
        model: null,
        activeModel: null,
        effort: null,
        skill: null,
        skillCatalog: { kind: 'empty' },
      };
    case 'set-access-mode':
    case 'access-mode':
      return { ...state, accessMode: action.mode };
    case 'set-model':
      return { ...state, model: action.model };
    case 'set-effort':
      return { ...state, effort: action.effort };
    case 'models': {
      const catalogIds = new Set(action.models.map((model) => model.id));
      const unavailable = state.model !== null && !catalogIds.has(state.model);
      const fallback = action.fallback || (state.agent !== 'codex' && unavailable);
      const next = {
        ...state,
        activeModel: action.activeModel ?? state.activeModel,
        models: action.models,
        model: fallback ? null : state.model,
      };
      const effort = state.effort ?? action.effort ?? null;
      return { ...next, effort: state.agent === 'codex' ? effort : supportedEffort(next, effort) };
    }
    case 'skills': {
      const catalogIds = new Set(action.skills.map((skill) => skill.id));
      return {
        ...state,
        skill: state.skill && !catalogIds.has(state.skill) ? null : state.skill,
        skillCatalog: skillCatalogOf(action),
      };
    }
    case 'set-skill':
      return {
        ...state,
        skill:
          action.skill && agentSkills(state.skillCatalog).some((skill) => skill.id === action.skill)
            ? action.skill
            : null,
      };
    case 'set-draft':
      return { ...state, contextIssue: null, draft: action.draft };
    case 'set-context':
      return { ...state, context: action.context, contextIssue: null };
    case 'set-context-issue':
      return { ...state, contextIssue: action.message };
    case 'request-composer-focus':
      return { ...state, composerFocusRequested: action.requested };
    case 'set-queue':
      return { ...state, queuedPrompts: boundedQueue(state, action.queue) };
    case 'steer-sent':
    case 'steer-taken':
    case 'steer-returned':
      return transitionFollowUp(state, action);
    case 'submit-prompt':
      return {
        ...state,
        preparingPrompt: null,
        preparingDraft: null,
        connection: withTurn(state.connection, { promptBlockId: action.id }),
        delivery: 'idle',
        title: !state.titleEdited && action.titleHint ? action.titleHint : state.title,
        context: action.clearDraft === false ? state.context : [],
        contextIssue: null,
        draft: action.clearDraft === false ? state.draft : '',
        skill: action.clearDraft === false ? state.skill : null,
        transcript: appendBlock(state.transcript, {
          at: action.at,
          ...(action.context.length > 0 ? { context: action.context } : {}),
          id: action.id,
          kind: 'user',
          text: action.text,
        }),
      };
    case 'turn-started':
      return {
        ...state,
        connection: withTurn(
          state.connection,
          agentActiveTurn(state.connection) ?? { promptBlockId: null },
        ),
      };
    case 'append-text':
      return {
        ...state,
        transcript: appendStreamingBlock(state.transcript, 'assistant', action.id, action.delta),
      };
    case 'append-thinking':
      return {
        ...state,
        transcript: appendStreamingBlock(state.transcript, 'thinking', action.id, action.delta),
      };
    case 'tool-started':
      return sameTranscript(state, startTool(state.transcript, action));
    case 'tool-output':
      return {
        ...state,
        transcript: appendToolOutput(state.transcript, action.id, action.delta),
      };
    case 'tool-finished':
      return {
        ...state,
        transcript: finishTool(state.transcript, action.id, action.content, action.isError),
      };
    case 'file-changed':
      return sameTranscript(state, recordFileChange(state.transcript, action));
    case 'turn-changed':
      return sameTranscript(
        state,
        recordTurnChanges(
          state.transcript,
          action,
          agentActiveTurn(state.connection)?.promptBlockId ?? null,
        ),
      );
    case 'permission-requested':
      return { ...state, transcript: requestToolPermission(state.transcript, action) };
    case 'reply-permission':
      return {
        ...state,
        transcript: replyToolPermission(
          state.transcript,
          action.toolUseId,
          action.allow,
          action.answers,
        ),
      };
    case 'settle-turn': {
      const delivery: AgentSessionState['delivery'] =
        state.delivery === 'stopping'
          ? 'stopped'
          : state.delivery === 'failed' || action.isError
            ? 'failed'
            : 'completed';
      const next = {
        ...state,
        ...returnSteers(state),
        connection: withTurn(state.connection, null),
        delivery,
        preparingPrompt: null,
        // Stop ends only the running turn. A turn that ends, completed or
        // stopped, releases a queue an earlier failure held; a failed one holds it.
        queuePaused: delivery === 'failed',
        transcript: stampClosingReply(
          settlePendingTools(
            state.transcript,
            state.delivery === 'stopping' ? 'cancelled' : action.isError ? 'error' : 'done',
          ),
          action.at,
          delivery,
        ),
      };
      return next;
    }
    case 'append-notice':
      return {
        ...state,
        transcript: appendBlock(state.transcript, {
          id: action.id,
          kind: 'notice',
          text: action.message,
        }),
      };
    case 'turn-fail': {
      const next = {
        ...state,
        preparingPrompt: null,
        ...returnSteers(state),
        delivery: 'failed' as const,
        queuePaused: true,
        connection: withTurn(state.connection, null),
        transcript: appendBlock(settlePendingTools(state.transcript, 'error'), {
          failure: action.failure,
          id: action.id,
          kind: 'error' as const,
          retryablePrompt: action.retryablePrompt,
          text: action.message,
        }),
      };
      return next;
    }
    case 'settle-error':
      return { ...state, transcript: settleErrorBlock(state.transcript, action.id) };
    case 'fail':
    case 'close': {
      const previous =
        state.connection.kind === 'failed' || state.connection.kind === 'closed'
          ? state.connection
          : undefined;
      const failure = action.failure ?? (action.kind === 'close' ? previous?.failure : undefined);
      const connection: AgentConnection =
        action.kind === 'fail'
          ? { kind: 'failed', message: action.message, ...(failure ? { failure } : {}) }
          : {
              kind: 'closed',
              message: action.message ?? (failure ? (previous?.message ?? null) : null),
              ...(failure ? { failure } : {}),
            };
      const next = {
        ...state,
        ...returnSteers(state),
        queuePaused: true,
        preparingPrompt: null,
        delivery:
          agentTurnIsActive(state.connection) || state.delivery === 'unknown'
            ? ('unknown' as const)
            : action.kind === 'fail' || action.message || state.delivery === 'preparing'
              ? ('failed' as const)
              : state.delivery,
        connection,
        transcript: settlePendingTools(state.transcript, 'error'),
      };
      return state.preparingDraft ? restoreClearedDraft(next, state.preparingDraft) : next;
    }
    case 'begin-restore':
      return {
        ...state,
        preparingPrompt: null,
        // New-chat preferences must not override the resumed native conversation.
        model: null,
        activeModel: null,
        connection: { kind: 'restoring' },
        delivery: state.delivery === 'unknown' ? 'unknown' : 'idle',
        title: action.title,
        titleEdited: true,
      };
    case 'restore':
      return {
        ...state,
        effort: action.effort,
        lastModified: action.lastModified,
        nativeSessionId: action.nativeSessionId,
        transcript: action.transcript,
      };
    case 'retire':
      return {
        ...state,
        preparingPrompt: null,
        preparingDraft: null,
        connection: { kind: 'retired' },
        delivery: 'stopped',
        queuePaused: true,
        contextIssue: null,
        ...retireQueue(state),
      };
    case 'dispose':
      return {
        ...state,
        connection: { kind: 'disposed' },
        preparingPrompt: null,
        preparingDraft: null,
      };
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

/** Puts a send's cleared snapshot back only while the composer is still empty,
 *  so a reader who has typed something newer never has it overwritten. */
function restoreClearedDraft(
  state: AgentSessionState,
  draft: AgentComposerDraft,
): AgentSessionState {
  if (state.draft !== '' || state.context.length > 0 || state.skill !== null)
    return { ...state, preparingDraft: null };
  return {
    ...state,
    preparingDraft: null,
    draft: draft.text,
    context: draft.context,
    skill: draft.skill,
  };
}

/** Declined edits preserve state identity and avoid subscriber re-renders. */
function sameTranscript(
  state: AgentSessionState,
  transcript: AgentTranscriptBlock[],
): AgentSessionState {
  return transcript === state.transcript ? state : { ...state, transcript };
}
