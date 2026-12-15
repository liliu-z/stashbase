/** Prompt submission, retry, edit, and continuation-draft ledger for one chat session. */
import type { AgentContextItem } from '@/features/agent/domain/context';
import type { AgentSkill } from '@/features/agent/domain/runtime-catalog';
import {
  agentSessionIsBusy,
  type AgentQueuedPrompt,
  type AgentSessionState,
} from '@/features/agent/domain/session';
import { latestFallbackTurn } from '@/features/agent/domain/session-transcript';

/** A prompt on its way out: what the user sees, and what goes on the wire. */
export interface PendingPrompt {
  context: AgentContextItem[];
  display: string;
  /** The catalog entry armed when the prompt was sent, if any. */
  skill: AgentSkill | null;
  wire: string;
  queuedId?: string;
}

/** What went out for one user turn: the wire text a retry resends exactly,
 *  and the text as typed, which an edit hands back to the composer. */
interface SentTurn {
  context?: AgentContextItem[];
  display: string;
  skill: string | null;
  wire: string;
}

export interface AgentPromptLedger {
  /** Holds a prompt until the connection that will carry it is live. */
  hold(prompt: PendingPrompt): void;
  /** Takes the held prompt, leaving nothing behind. */
  takeHeld(): PendingPrompt | null;
  /** Records what went out under a transcript block id. */
  recordTurn(blockId: string, turn: SentTurn): void;
  turnFor(blockId: string): SentTurn | undefined;
}

export function createPromptLedger(): AgentPromptLedger {
  let held: PendingPrompt | null = null;
  const turnByBlock = new Map<string, SentTurn>();

  return {
    hold(prompt) {
      held = prompt;
    },
    takeHeld() {
      const prompt = held;
      held = null;
      return prompt;
    },
    recordTurn(blockId, turn) {
      turnByBlock.set(blockId, turn);
    },
    turnFor(blockId) {
      return turnByBlock.get(blockId);
    },
  };
}

export interface AgentContinuationDraft {
  text: string;
  context: readonly AgentContextItem[];
  uploads: ReadonlyMap<string, File>;
  skill: string | null;
}

/** Reuse only the settled submission identified by the size-limit error. */
export function createContinuationDraft(
  current: AgentSessionState,
  errorBlockId: string,
  ledger: AgentPromptLedger,
  transientFiles: ReadonlyMap<string, File>,
): AgentContinuationDraft | null {
  if (
    current.connection.kind === 'retired' ||
    agentSessionIsBusy(current) ||
    current.delivery === 'unknown'
  )
    return null;
  const errorIndex = current.transcript.findIndex((block) => block.id === errorBlockId);
  const failure = current.transcript[errorIndex];
  const turn = ledger.turnFor(errorBlockId);
  if (failure?.kind !== 'error' || failure.failure !== 'context-too-large' || !turn) return null;

  const history = current.transcript.slice(0, errorIndex);
  const promptIndex = history.findLastIndex((block) => block.kind === 'user');
  const recent = history
    .slice(0, Math.max(0, promptIndex))
    .filter((block) => block.kind === 'user' || block.kind === 'assistant')
    .filter((block) => block.kind === 'user' || block.turnOutcome === 'completed')
    .slice(-4)
    .map(
      (block) =>
        `${block.kind === 'user' ? 'Earlier request' : 'Earlier reply'}\n${block.text.slice(0, 800)}`,
    );
  const text = recent.length
    ? `Current request\n${turn.display}\n\nSelected excerpts from the previous chat\n${recent.join('\n\n')}`
    : turn.display;
  return draftWithFiles(text, turn.context ?? [], turn.skill, transientFiles);
}

export type FallbackRequest = { queuedId: string } | { errorBlockId: string };

/** A different provider gets only the visible request and its references.
 * Never copy the wire prompt, native skill, earlier turns or queued work. */
export function createFallbackDraft(
  current: AgentSessionState,
  request: FallbackRequest | undefined,
  ledger: AgentPromptLedger,
  transientFiles: ReadonlyMap<string, File>,
): AgentContinuationDraft | null {
  if (!request) return draftWithFiles(current.draft, current.context, null, transientFiles);
  if ('queuedId' in request) {
    const row = current.queuedPrompts.find((entry) => entry.id === request.queuedId);
    return row ? draftWithFiles(row.text, row.context, null, transientFiles) : null;
  }
  if (
    current.delivery !== 'failed' ||
    latestFallbackTurn(current.transcript)?.id !== request.errorBlockId
  )
    return null;
  const turn = ledger.turnFor(request.errorBlockId);
  return turn ? draftWithFiles(turn.display, turn.context ?? [], null, transientFiles) : null;
}

function draftWithFiles(
  text: string,
  context: readonly AgentContextItem[],
  skill: string | null,
  transientFiles: ReadonlyMap<string, File>,
): AgentContinuationDraft {
  const uploads = new Map<string, File>();
  for (const item of context) {
    if (item.kind !== 'transient') continue;
    const file = transientFiles.get(item.path);
    if (file) uploads.set(item.path, file);
  }
  return { text, context, uploads, skill };
}

/** One queue row as the composer reports it: context and skill are absent
 *  unless the composer is replaying a snapshot it already holds. */
export interface QueueEntry {
  id: string;
  text: string;
  context?: AgentContextItem[] | undefined;
  skill?: string | null | undefined;
}

/** Capture context once when a draft enters the queue. Removing a row only
 * removes it; explicit reuse is owned by the session controls. */
/** The queue as entries, with one more follow-up after the rest. */
export function queueWith(state: AgentSessionState, text: string): QueueEntry[] {
  const entries = state.queuedPrompts.map(({ id, text: queued }) => ({ id, text: queued }));
  return [...entries, { id: crypto.randomUUID(), text }];
}

export function planQueue(state: AgentSessionState, entries: readonly QueueEntry[]) {
  const previous = new Map(state.queuedPrompts.map((prompt) => [prompt.id, prompt]));
  let draftTaken = false;
  const queue: AgentQueuedPrompt[] = entries.map((entry) => {
    const known = previous.get(entry.id);
    if (known) return { ...known, text: entry.text };
    const context = entry.context ?? (draftTaken ? [] : state.context);
    const skill = entry.skill ?? (draftTaken ? null : state.skill);
    draftTaken = true;
    return { context, id: entry.id, skill, text: entry.text };
  });
  return { queue, draftTaken };
}

/** The bundled runtime consumes explicit file parts; provider-owned CLIs read
 * the paths already included in their native prompt text. */
export function attachmentFields(
  agent: AgentSessionState['agent'],
  context: readonly AgentContextItem[] = [],
): { attachments?: string[] } {
  const attachments = context.flatMap((item) => (item.kind === 'transient' ? [item.path] : []));
  return agent === 'stashbase' && attachments.length ? { attachments } : {};
}

/** Native title hints never replace a title the reader chose. */
export function promptTitleHint(
  current: AgentSessionState,
  prompt: PendingPrompt,
): string | undefined {
  return current.transcript.some((block) => block.kind === 'user')
    ? undefined
    : current.titleEdited
      ? current.title
      : (prompt.display || (prompt.skill ? `/${prompt.skill.label}` : 'Attached files'))
          .replace(/\s+/g, ' ')
          .slice(0, 80);
}
