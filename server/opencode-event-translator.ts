import type { ContextOverflowError, EventMessagePartDelta, EventPermissionAsked } from '@opencode-ai/sdk/v2/types';
import type { Event, FileDiff, Part, ToolPart } from '@opencode-ai/sdk';
import { boundSessionTitle } from '../shared/protocols/http/agent-sessions.ts';
import type { AgentServerEvent } from './agent-contract.ts';
import { agentTurnErrorEvent, agentTurnRetryEvent } from './agent-turn-failure.ts';
import { INTERRUPTED_MODEL_RESPONSE } from './hosted-agent-stream.ts';

// The pinned native binary emits this recovery event; the legacy SDK's Event
// union omits it. Keep the extension at the native protocol boundary.
type ContextOverflowEvent = { type: 'session.error'; properties: { sessionID?: string; error: ContextOverflowError } };
export type OpenCodeEvent = Event | EventPermissionAsked | EventMessagePartDelta | ContextOverflowEvent;

/** Keep OpenCode's provider-specific tool vocabulary behind the adapter.
 * The renderer, history replay, and permission cards all consume the same
 * stable names already used by the Shared Agent Contract. */
export function normalizeOpenCodeToolName(name: string): string {
  switch (name.toLowerCase()) {
    case 'bash': return 'Bash';
    case 'read': return 'Read';
    case 'write': return 'Write';
    case 'edit': case 'patch': case 'apply_patch': return 'Edit';
    case 'multiedit': case 'multi_edit': return 'MultiEdit';
    case 'glob': return 'Glob';
    case 'list': return 'List';
    case 'grep': return 'Grep';
    case 'webfetch': case 'web_fetch': return 'WebFetch';
    case 'websearch': case 'web_search': return 'WebSearch';
    case 'todowrite': case 'todo_write': return 'TodoWrite';
    case 'todoread': case 'todo_read': return 'TodoRead';
    case 'question': return 'AskUserQuestion';
    default: return name;
  }
}

/** SDK error envelopes are authored explicitly; never include request bodies. */
export function providerErrorDiagnostic(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error;
  const record = error as { name?: unknown; data?: Record<string, unknown> };
  const data = record.data ?? {};
  const headers = data.responseHeaders as Record<string, unknown> | undefined;
  return {
    name: record.name,
    code: record.name,
    message: data.message,
    status: data.statusCode,
    response_body: data.responseBody,
    request_id: headers?.['x-request-id'] ?? headers?.['request-id'] ?? headers?.['x-amzn-requestid'],
  };
}

export function nativeErrorMessage(
  error: Extract<Event, { type: 'session.error' }>['properties']['error'] | ContextOverflowError,
): string {
  if (!error) return 'The agent turn failed.';
  if ('data' in error && error.data && typeof error.data === 'object') {
    const data = error.data as { message?: unknown; responseBody?: unknown };
    if (typeof data.message === 'string' && data.message) {
      // OpenCode serializes SSE error objects into UnknownError prose. Decode
      // only our terminal envelope; all other provider messages stay intact.
      try {
        if (JSON.parse(data.message)?.code === INTERRUPTED_MODEL_RESPONSE.code) return INTERRUPTED_MODEL_RESPONSE.message;
      } catch { /* ordinary provider prose */ }
      return data.message;
    }
    if (typeof data.responseBody === 'string' && data.responseBody) return data.responseBody;
  }
  return error.name;
}

function nativeTurnError(
  error: Extract<Event, { type: 'session.error' }>['properties']['error'] | ContextOverflowError,
  compacting: boolean,
): Extract<AgentServerEvent, { t: 'error' }> {
  const event = agentTurnErrorEvent(nativeErrorMessage(error));
  const data = error?.data as { responseBody?: string; message?: string } | undefined;
  for (const body of [data?.responseBody, data?.message]) {
    if (!body?.startsWith('{')) continue;
    try {
      const { error: refusal } = JSON.parse(body);
      if (typeof refusal?.message === 'string'
        && (refusal.code === 'agent_attachment_recovery_required' || refusal.code === 'agent_request_size_limit')) {
        return { t: 'error', message: refusal.message, failure: { kind: 'context-too-large' } };
      }
    } catch { /* ordinary provider prose */ }
  }
  return compacting && !event.failure
    ? { ...event, failure: { kind: 'context-too-large' } }
    : event;
}

/** Stateful because OpenCode may send cumulative parts without `delta`, and
 * because its busy/idle events can overlap the prompt acknowledgement. */
export class OpenCodeEventTranslator {
  private sessionId: string | null = null;
  private turnActive = false;
  private nativeTurnStarted = false;
  private stopping = false;
  private lastFinishReason: string | undefined;
  private completion: Record<string, string | number> = {};
  private turnNumber = 0;
  private readonly messageTurns = new Map<string, number>();
  private readonly content = new Map<string, { text: string; type: 'text' | 'reasoning'; messageID: string }>();
  private readonly tools = new Map<string, ToolPart['state']['status']>();
  private readonly toolNames = new Map<string, string>();
  private readonly toolInputs = new Map<string, Record<string, unknown>>();
  private readonly diffs = new Set<string>();
  private diffCounter = 0;
  private readonly errors = new Set<string>();
  private pendingContextOverflow: string | undefined;
  private retrying = false;
  /** OpenCode streams the reader's own prompt as parts too; only its role,
   * announced on the message before its parts, tells them from the reply.
   * Internal compaction summaries are likewise kept out of visible prose. */
  private readonly userMessages = new Set<string>();
  private readonly summaryMessages = new Set<string>();

  bindSession(id: string): void { this.sessionId = id; }
  beginTurn(): AgentServerEvent[] {
    if (this.turnActive) return [];
    this.turnActive = true;
    this.stopping = false;
    this.turnNumber++;
    this.nativeTurnStarted = false;
    this.lastFinishReason = undefined;
    this.pendingContextOverflow = undefined;
    this.completion = {};
    this.diffs.clear();
    this.errors.clear();
    this.retrying = false;
    return [{ t: 'turn-start' }];
  }
  isTurnActive(): boolean { return this.turnActive; }
  diagnostic(cause?: unknown): unknown {
    return {
      name: 'OpenCodeTurn',
      code: 'OPENCODE_TURN_FAILURE',
      message: `Native model completion: ${JSON.stringify(this.completion)}`,
      cause,
    };
  }
  private recordCompletion(messageId: string, finish: string, tokens: { input: number; output: number; reasoning: number }): void {
    this.lastFinishReason = finish;
    this.completion = {
      message_id: messageId,
      finish_reason: finish,
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      reasoning_tokens: tokens.reasoning,
    };
  }
  endTurnWithError(): AgentServerEvent[] { return this.finishTurn(true); }
  requestInterrupt(): void { this.stopping = true; }
  endTurnAfterInterrupt(): AgentServerEvent[] { return this.finishTurn(false, true); }

  translate(event: OpenCodeEvent): AgentServerEvent[] {
    switch (event.type) {
      case 'session.status': {
        if (!this.matches(event.properties.sessionID)) return [];
        if (event.properties.status.type === 'busy') {
          // Only a prompt's own beginTurn() owns a turn. A stopped native run
          // can report busy again with no turn open; leave it to the session
          // loop, which aborts it, and keep it out of the UI.
          if (!this.turnActive) return [];
          this.nativeTurnStarted = true;
          if (!this.retrying) return [];
          this.retrying = false;
          return [{ t: 'turn-status', state: 'active' }];
        }
        if (event.properties.status.type === 'retry') {
          if (!this.turnActive) return [];
          this.retrying = true;
          const { message, attempt, next } = event.properties.status;
          return [agentTurnRetryEvent({ reason: message, attempt, nextAt: next })];
        }
        return this.finishTurn(false);
      }
      case 'session.idle':
        return this.matches(event.properties.sessionID) ? this.finishTurn(false) : [];
      case 'session.error': {
        if (event.properties.sessionID && !this.matches(event.properties.sessionID)) return [];
        // Only an active submitted turn owns error output; late errors from a
        // stopped or stray native run must neither surface nor poison `errors`.
        if (!this.turnActive) return [];
        if (this.stopping && event.properties.error?.name === 'MessageAbortedError') return [];
        const message = nativeErrorMessage(event.properties.error);
        // OpenCode emits this before attempting compaction. It is terminal
        // only if native idle arrives without a successful continuation, or a
        // message records a final error (including a failed summary).
        if (event.properties.error?.name === 'ContextOverflowError' && this.turnActive && this.nativeTurnStarted) {
          const first = this.pendingContextOverflow === undefined;
          this.pendingContextOverflow = message;
          return first ? [{ t: 'notice', message: 'The model context limit was reached. The agent is trying to compact the conversation.' }] : [];
        }
        const events: AgentServerEvent[] = [];
        if (!this.errors.has(message)) {
          this.errors.add(message);
          events.push(nativeTurnError(event.properties.error, this.pendingContextOverflow !== undefined));
        }
        // A running native turn still owns cleanup until idle. Its message
        // error can arrive even after idle, so retain message/turn attribution.
        if (!this.nativeTurnStarted) events.push(...this.finishTurn(true));
        return events;
      }
      case 'session.updated':
        return this.matches(event.properties.info.id)
          ? [{ t: 'session-title', title: boundSessionTitle(event.properties.info.title) }]
          : [];
      case 'session.diff':
        if (!this.matches(event.properties.sessionID) || !this.turnActive) return [];
        return event.properties.diff.flatMap((diff) => this.fileDiff(diff));
      case 'message.updated': {
        const info = event.properties.info;
        if (!this.matches(info.sessionID)) return [];
        if (!this.messageTurns.has(info.id)) this.messageTurns.set(info.id, this.turnNumber);
        if (info.role === 'user') this.userMessages.add(info.id);
        if (info.role !== 'assistant' || !this.turnActive || this.messageTurns.get(info.id) !== this.turnNumber) return [];
        const events: AgentServerEvent[] = [];
        if (info.summary) {
          const first = !this.summaryMessages.has(info.id);
          this.summaryMessages.add(info.id);
          if (first && this.pendingContextOverflow === undefined && !info.error) {
            events.push({ t: 'notice', message: 'Compacting conversation history to stay within the context window.' });
          }
        }
        if (info.finish) this.recordCompletion(info.id, info.finish, info.tokens);
        if (!info.summary && !info.error && info.finish && !['unknown', 'error'].includes(info.finish)) {
          this.pendingContextOverflow = undefined;
        }
        if (!info.error) return events;
        if (this.stopping && info.error.name === 'MessageAbortedError') return events;
        const message = nativeErrorMessage(info.error);
        if (this.errors.has(message)) return events;
        this.errors.add(message);
        return [...events, nativeTurnError(info.error, this.pendingContextOverflow !== undefined || Boolean(info.summary))];
      }
      case 'message.part.updated':
        return this.part(event.properties.part, event.properties.delta);
      case 'message.part.delta': {
        const { sessionID, messageID, partID, field, delta } = event.properties;
        if (!this.matches(sessionID) || !this.turnActive || field !== 'text'
            || this.userMessages.has(messageID) || this.summaryMessages.has(messageID)
            || this.messageTurns.get(messageID) !== this.turnNumber) return [];
        const part = this.content.get(partID);
        if (!part || part.messageID !== messageID || !delta) return [];
        part.text += delta;
        this.retrying = false;
        return [{ t: part.type === 'text' ? 'text' : 'thinking', delta }];
      }
      case 'permission.asked':
      case 'permission.updated': {
        const permission = event.properties;
        if (!this.matches(permission.sessionID)) return [];
        const callId = 'permission' in permission ? permission.tool?.callID : permission.callID;
        const name = 'permission' in permission ? permission.permission : permission.type;
        const toolName = (callId && this.toolNames.get(callId)) || normalizeOpenCodeToolName(name);
        const toolInput = callId ? this.toolInputs.get(callId) : undefined;
        const metadata = permission.metadata && typeof permission.metadata === 'object' ? permission.metadata : {};
        const input = (toolName.startsWith('stashbase_') || ['Read', 'Glob', 'Grep', 'List'].includes(toolName)) && toolInput
          ? toolInput
          : ['Write', 'Edit', 'MultiEdit'].includes(toolName) && toolInput
            ? { ...metadata, ...toolInput }
            : metadata;
        return [{
          t: 'permission',
          id: permission.id,
          toolUseId: callId ?? permission.id,
          name: toolName,
          title: 'title' in permission ? permission.title || null : null,
          input,
        }];
      }
      default:
        return [];
    }
  }

  private matches(id: string): boolean { return this.sessionId === id; }

  private finishTurn(isError: boolean, interrupted = false): AgentServerEvent[] {
    if (!this.turnActive) return [];
    // Native idle can arrive before the abort RPC confirms cancellation.
    if (this.stopping && !isError && !interrupted) return [];
    // `session.status: idle` and `session.idle` can straddle the next prompt.
    // Its optimistic start is not evidence that the native runtime started it.
    if (!isError && !interrupted && !this.nativeTurnStarted) return [];
    const events: AgentServerEvent[] = [];
    if (!interrupted && this.pendingContextOverflow && !this.errors.size) {
      events.push({ t: 'error', message: this.pendingContextOverflow, failure: { kind: 'context-too-large' } });
      isError = true;
    }
    this.pendingContextOverflow = undefined;
    if (!isError && !interrupted && this.lastFinishReason === 'unknown' && !this.errors.size) {
      events.push(agentTurnErrorEvent('The agent model stopped without a complete response. The task may be incomplete; completed file changes have been kept.'));
      isError = true;
    }
    isError ||= this.errors.size > 0;
    this.turnActive = false;
    this.retrying = false;
    this.errors.clear();
    return [...events, { t: 'turn-end', isError }];
  }

  private part(part: Part, delta?: string): AgentServerEvent[] {
    if (!this.matches(part.sessionID) || this.userMessages.has(part.messageID)) return [];
    if (!this.messageTurns.has(part.messageID)) this.messageTurns.set(part.messageID, this.turnNumber);
    if (!this.turnActive || this.messageTurns.get(part.messageID) !== this.turnNumber) return [];
    if (this.summaryMessages.has(part.messageID)) {
      if (part.type === 'retry' && !this.retrying) {
        this.retrying = true;
        return [agentTurnRetryEvent({
          attempt: part.attempt,
          reason: part.error?.data?.message,
          status: part.error?.data?.statusCode,
        })];
      }
      return [];
    }
    if (part.type === 'step-finish') this.recordCompletion(part.messageID, part.reason, part.tokens);
    if (part.type === 'text' || part.type === 'reasoning') {
      const previous = this.content.get(part.id)?.text ?? '';
      const next = part.text;
      const addition = delta ?? (next.startsWith(previous) ? next.slice(previous.length) : next);
      this.content.set(part.id, { text: next, type: part.type, messageID: part.messageID });
      if (!addition) return [];
      this.retrying = false;
      return [{ t: part.type === 'text' ? 'text' : 'thinking', delta: addition }];
    }
    if (part.type === 'retry') {
      if (this.retrying) return [];
      this.retrying = true;
      return [agentTurnRetryEvent({
        attempt: part.attempt,
        reason: part.error?.data?.message,
        status: part.error?.data?.statusCode,
      })];
    }
    if (part.type !== 'tool') return [];
    this.retrying = false;
    return this.tool(part);
  }

  private tool(part: ToolPart): AgentServerEvent[] {
    const id = part.callID;
    const prior = this.tools.get(id);
    const name = normalizeOpenCodeToolName(part.tool);
    const events: AgentServerEvent[] = [];
    this.toolNames.set(id, name);
    if (part.state.status !== 'pending') this.toolInputs.set(id, part.state.input);
    // Pending carries a partially parsed argument object. Wait for running
    // (or a direct terminal state) so the stable protocol opens one card with
    // the complete input rather than freezing the first partial snapshot.
    if (part.state.status !== 'pending' && (!prior || prior === 'pending')) {
      events.push({ t: 'tool', id, name, input: part.state.input });
    }
    if ((part.state.status === 'completed' || part.state.status === 'error') && prior !== part.state.status) {
      if (!(this.stopping && part.state.status === 'error' && part.state.error === 'Tool execution aborted')) {
        events.push({
          t: 'tool-result',
          id,
          content: part.state.status === 'completed' ? part.state.output : part.state.error,
          isError: part.state.status === 'error',
        });
      }
    }
    this.tools.set(id, part.state.status);
    return events;
  }

  private fileDiff(diff: FileDiff): AgentServerEvent[] {
    const key = `${diff.file}\0${diff.before}\0${diff.after}`;
    if (this.diffs.has(key)) return [];
    this.diffs.add(key);
    return [{
      t: 'file-diff',
      id: `diff:${this.sessionId}:${++this.diffCounter}`,
      file: diff.file,
      before: diff.before,
      after: diff.after,
      additions: diff.additions,
      deletions: diff.deletions,
    }];
  }
}
