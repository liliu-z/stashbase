/** The reducer and selectors keep transport state separate from turn outcomes.
 * Transcript work belongs to session-transcript; one exhaustive switch owns
 * the connection, composer, catalog and project scope. */
import { agentActiveTurn, agentTurnIsActive } from './session-selectors';
export {
  agentReconnectAttempt,
  agentTurnIsActive,
  agentTurnRetry,
  agentCanSend,
  agentComposerAccepts,
  agentSessionPhase,
  agentSkills,
  agentSessionIsUnstarted,
  agentCanChangeAgent,
  agentResumeSessionId,
  agentSessionIsBlank,
  agentScopesEqual,
  scopeForWindowFolder,
  agentScopeKey,
  scopeLabel,
  agentWorkStatus,
  agentSessionIsBusy,
} from './session-selectors';
import { restorePreparingDraft, transitionComposer } from './session-draft';
import {
  type AgentActiveTurn,
  type AgentConnection,
  type AgentSessionAction,
  type AgentSessionState,
} from './session-state';
import {
  appendBlock,
  appendStreamingBlock,
  appendToolOutput,
  finishTool,
  markClosingReplyOutcome,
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
  type AgentTurnRetryStatus,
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

function clearTurnRetry(connection: AgentConnection): AgentConnection {
  return connection.kind === 'live' && connection.turn?.retry
    ? { kind: 'live', turn: { promptBlockId: connection.turn.promptBlockId } }
    : connection;
}

export function transitionAgentSession(
  state: AgentSessionState,
  action: AgentSessionAction,
): AgentSessionState {
  switch (action.kind) {
    case 'connect': {
      const wasActive = agentTurnIsActive(state.connection);
      const returned = returnSteers(state);
      return {
        ...state,
        ...returned,
        queuePaused: (state.queuePaused || wasActive) && returned.queuedPrompts.length > 0,
        delivery: wasActive ? 'unknown' : state.delivery,
        connection: { attempt: action.attempt, kind: 'connecting' },
        transcript: wasActive
          ? settlePendingTools(state.transcript, 'cancelled')
          : state.transcript,
      };
    }
    case 'schedule-reconnect': {
      const wasActive = agentTurnIsActive(state.connection);
      const returned = returnSteers(state);
      return {
        ...state,
        preparingPrompt: null,
        ...restorePreparingDraft(state),
        ...returned,
        queuePaused: returned.queuedPrompts.length > 0,
        delivery: wasActive
          ? 'unknown'
          : state.delivery === 'preparing'
            ? 'failed'
            : state.delivery,
        connection: { attempt: action.attempt, kind: 'reconnecting' },
        transcript: wasActive
          ? settlePendingTools(state.transcript, 'cancelled')
          : state.transcript,
      };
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
      return {
        ...state,
        nativeSessionId: action.id,
        nativeSessionResumable:
          action.resumable === undefined ? state.nativeSessionResumable : action.resumable,
      };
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
        transcript:
          state.delivery === 'unknown' && action.value === 'stopped'
            ? markClosingReplyOutcome(settlePendingTools(state.transcript, 'cancelled'), 'stopped')
            : state.transcript,
      };
    case 'pause-queue':
      return { ...state, queuePaused: action.paused };
    case 'reset-draft-connection':
      return {
        ...state,
        ...restorePreparingDraft(state),
        connection: { kind: 'draft' },
        delivery: 'idle',
        preparingPrompt: null,
      };
    case 'select-agent':
      return {
        ...state,
        agent: action.agent,
        // All runtimes share Auto and Turbo, so switching agents keeps the
        // conversation's chosen mode instead of dropping back to Auto.
        accessMode: state.accessMode,
        accessModes: { ...state.accessModes, [state.agent]: state.accessMode },
        nativeSessionId: null,
        nativeSessionResumable: null,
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
    case 'clear-draft-for-send':
    case 'restore-preparing-draft':
    case 'models':
    case 'skills':
    case 'set-skill':
    case 'set-draft':
    case 'set-context':
    case 'set-context-issue':
      return transitionComposer(state, action);
    case 'request-composer-focus':
      return { ...state, composerFocusRequested: action.requested };
    case 'set-queue': {
      const queuedPrompts = boundedQueue(state, action.queue);
      return {
        ...state,
        queuedPrompts,
        queuePaused: queuedPrompts.length > 0 ? state.queuePaused : false,
      };
    }
    case 'steer-sent':
    case 'steer-taken':
    case 'steer-returned':
      return transitionFollowUp(state, action);
    case 'submit-prompt':
      return {
        ...state,
        preparingPrompt: null,
        preparingDraft: null,
        queuePaused: false,
        connection: withTurn(state.connection, { promptBlockId: action.id }),
        delivery: 'idle',
        title: !state.titleEdited && action.titleHint ? action.titleHint : state.title,
        contextIssue: null,
        transcript: appendBlock(state.transcript, {
          at: action.at,
          ...(action.context.length > 0 ? { context: action.context } : {}),
          ...(action.promptTurnId ? { promptTurnId: action.promptTurnId } : {}),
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
    case 'turn-status': {
      if (state.connection.kind !== 'live' || !state.connection.turn) return state;
      if (action.state === 'active') {
        const connection = clearTurnRetry(state.connection);
        return connection === state.connection ? state : { ...state, connection };
      }
      return {
        ...state,
        connection: {
          kind: 'live',
          turn: {
            promptBlockId: state.connection.turn.promptBlockId,
            retry: {
              ...(action.message === undefined ? {} : { message: action.message }),
              ...(action.attempt === undefined ? {} : { attempt: action.attempt }),
              ...(action.maxAttempts === undefined ? {} : { maxAttempts: action.maxAttempts }),
              ...(action.nextAt === undefined ? {} : { nextAt: action.nextAt }),
            },
          },
        },
      };
    }
    case 'append-text':
      return {
        ...state,
        connection: clearTurnRetry(state.connection),
        transcript: appendStreamingBlock(state.transcript, 'assistant', action.id, action.delta),
      };
    case 'append-thinking':
      return {
        ...state,
        connection: clearTurnRetry(state.connection),
        transcript: appendStreamingBlock(state.transcript, 'thinking', action.id, action.delta),
      };
    case 'tool-started': {
      const connection = clearTurnRetry(state.connection);
      const transcript = startTool(state.transcript, action);
      return connection === state.connection && transcript === state.transcript
        ? state
        : { ...state, connection, transcript };
    }
    case 'tool-output':
      return {
        ...state,
        connection: clearTurnRetry(state.connection),
        transcript: appendToolOutput(state.transcript, action.id, action.delta),
      };
    case 'tool-finished':
      return {
        ...state,
        connection: clearTurnRetry(state.connection),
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
      return {
        ...state,
        connection: clearTurnRetry(state.connection),
        transcript: requestToolPermission(state.transcript, action),
      };
    case 'reply-permission':
      return {
        ...state,
        transcript: replyToolPermission(
          state.transcript,
          action.toolUseId,
          action.allow,
          action.answers,
          action.switchToTurbo,
        ),
      };
    case 'settle-turn': {
      const returned = returnSteers(state);
      const delivery =
        state.delivery === 'stopping'
          ? 'stopped'
          : state.delivery === 'failed' || action.isError
            ? 'failed'
            : 'completed';
      return {
        ...state,
        ...returned,
        connection: withTurn(state.connection, null),
        delivery,
        preparingPrompt: null,
        // Stop and failure hold any remaining queue; a later completed turn
        // releases the hold.
        queuePaused:
          returned.queuedPrompts.length > 0 && (delivery === 'failed' || delivery === 'stopped'),
        transcript: stampClosingReply(
          settlePendingTools(
            state.transcript,
            state.delivery === 'stopping' ? 'cancelled' : action.isError ? 'error' : 'done',
          ),
          action.at,
          delivery,
        ),
      };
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
      const returned = returnSteers(state);
      return {
        ...state,
        preparingPrompt: null,
        ...returned,
        delivery: 'failed',
        queuePaused: returned.queuedPrompts.length > 0,
        connection: withTurn(state.connection, null),
        transcript: appendBlock(settlePendingTools(state.transcript, 'error'), {
          failure: action.failure,
          id: action.id,
          kind: 'error',
          retryablePrompt: action.retryablePrompt,
          text: action.message,
        }),
      };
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
      const returned = returnSteers(state);
      return {
        ...state,
        ...restorePreparingDraft(state),
        ...returned,
        queuePaused: returned.queuedPrompts.length > 0,
        preparingPrompt: null,
        delivery:
          agentTurnIsActive(state.connection) || state.delivery === 'unknown'
            ? 'unknown'
            : action.kind === 'fail' || action.message || state.delivery === 'preparing'
              ? 'failed'
              : state.delivery,
        connection,
        transcript: settlePendingTools(
          state.transcript,
          agentTurnIsActive(state.connection) ? 'cancelled' : 'error',
        ),
      };
    }
    case 'begin-restore':
      return {
        ...state,
        preparingPrompt: null,
        preparingDraft: null,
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
        nativeSessionResumable: true,
        transcript: action.transcript,
      };
    case 'retire':
      return {
        ...state,
        preparingPrompt: null,
        ...restorePreparingDraft(state),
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

/** Declined edits preserve state identity and avoid subscriber re-renders. */
function sameTranscript(
  state: AgentSessionState,
  transcript: AgentTranscriptBlock[],
): AgentSessionState {
  return transcript === state.transcript ? state : { ...state, transcript };
}
