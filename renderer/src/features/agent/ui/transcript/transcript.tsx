/** Presents shaped conversation blocks in order, with day breaks and a quiet
 *  action row for settled prompts and replies. */
import { Fragment, memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { ChatMessage } from '@/components/ui/chat-message';
import { ThinkingIndicator } from '@/components/ui/thinking-indicator';
import type { AgentContextItem } from '@/features/agent/domain/context';
import { agentQuestions } from '@/features/agent/domain/question';
import {
  latestUserBlock,
  type AgentTranscriptBlock,
  type AgentTurnRetryStatus,
} from '@/features/agent/domain/session';
import type { AgentPermissionDecision } from '@/features/agent/domain/session-command';
import { replyTimeLabel, startOfLocalDay, transcriptDayBreaks } from '@/features/agent/domain/time';
import type { AgentModelRefreshView } from '@/features/agent/hooks/use-agent-model-refresh';
import type { AgentRuntimeUpdateView } from '@/features/agent/hooks/use-agent-runtime-update';
import type { PassageLocation } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';

import { AgentActivityGroup, visibleActivitySteps } from './activity';
import { CopyAction } from './copy-action';
import { DayDivider } from './day-divider';
import { AgentMarkdown } from './markdown';
import { AgentPermissionCard } from './permission-card';
import { AgentQuestionCard } from './question-card';
import {
  closingReplies,
  transcriptGroups,
  transcriptTurns,
  type TranscriptGroup,
} from './transcript-order';
import { AgentTurnChangesCard, type AgentTurnChangeReview } from './turn-changes-card';
import { TurnFailure } from './turn-failure';
import { TurnProcess } from './turn-process';

export { closingReplies } from './transcript-order';

import { useTranscriptPage } from './use-transcript-page';
import { UserMessage } from './user-message';

/** A request being prepared or waiting for the running turn to read it. */
export interface PendingFollowUp {
  id: string;
  text: string;
  context: AgentContextItem[];
}

interface TranscriptDecisions {
  alternative?: { blockId: string; content: ReactNode } | undefined;
  onPermission(
    toolUseId: string,
    permissionId: string,
    allow: boolean,
    decision?: AgentPermissionDecision,
  ): boolean;
  onRetry(errorBlockId: string): boolean;
  onContinueInNewChat?: ((errorBlockId: string) => boolean) | undefined;
  onSignIn?: (() => void) | undefined;
  onUpdateApp?: (() => void) | undefined;
  /** The chat's agent was signed in again after refusing its credentials. */
  signedIn?: boolean | undefined;
}

const NO_PENDING: readonly PendingFollowUp[] = [];

function formatRetryStatusLabel(retry: AgentTurnRetryStatus, now: number): string {
  const remaining =
    retry.nextAt !== undefined ? Math.max(0, Math.ceil((retry.nextAt - now) / 1000)) : 0;
  const action = remaining > 0 ? `Retrying in ${remaining}s…` : 'Retrying…';
  const prefix = retry.message?.trim();
  return prefix ? `${prefix} ${action}` : action;
}

const SLOW_WAIT_THRESHOLD_MS = 20_000;

function activeTurnProgressKey(blocks: readonly AgentTranscriptBlock[]): string {
  const last = blocks.at(-1);
  if (!last) return '0';
  switch (last.kind) {
    case 'assistant':
    case 'thinking':
      return `${blocks.length}:${last.id}:${last.text.length}`;
    case 'tool':
      return `${blocks.length}:${last.id}:${last.status}:${last.result?.length ?? 0}`;
    default:
      return `${blocks.length}:${last.id}:${last.kind}`;
  }
}

function WaitingTurnIndicator({
  progressKey,
  showInitial,
}: {
  progressKey: string;
  showInitial: boolean;
}) {
  const [slowKey, setSlowKey] = useState<string | null>(null);
  const slow = slowKey === progressKey;
  useEffect(() => {
    const timer = setTimeout(() => setSlowKey(progressKey), SLOW_WAIT_THRESHOLD_MS);
    return () => clearTimeout(timer);
  }, [progressKey]);
  if (!showInitial && !slow) return null;
  return (
    <ThinkingIndicator
      className="px-0"
      {...(slow ? { label: 'Still waiting for a response… You can stop and retry anytime.' } : {})}
      size="compact"
    />
  );
}

function RetryStatusIndicator({ retry }: { retry: AgentTurnRetryStatus }) {
  const [now, setNow] = useState(() => Date.now());
  const nextAt = retry.nextAt;
  useEffect(() => {
    if (nextAt === undefined || nextAt <= Date.now()) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= nextAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [nextAt]);
  return (
    <ThinkingIndicator className="px-0" label={formatRetryStatusLabel(retry, now)} size="compact" />
  );
}

const TranscriptBlock = memo(function TranscriptBlock({
  block,
  canSwitchToTurbo,
  closing,
  editable,
  alternative,
  modelRefresh,
  now,
  onEditPrompt,
  onOpenExternal,
  onOpenSource,
  onReviewTurnChange,
  projectPathFor,
  sourceFor,
  onPermission,
  onContinueInNewChat,
  onRetry,
  onSignIn,
  onUpdateApp,
  promptAt,
  runtimeUpdate,
  signedIn,
  transientFile,
}: TranscriptDecisions & {
  block: AgentTranscriptBlock;
  canSwitchToTurbo?: boolean | undefined;
  /** This reply closes a settled turn, so it carries the copy and time row. */
  closing: boolean;
  /** This prompt is the latest and its turn has settled, so it can be taken
   *  back into the composer. */
  editable: boolean;
  modelRefresh?: AgentModelRefreshView | undefined;
  now: number;
  onEditPrompt?: ((blockId: string) => void) | undefined;
  onOpenExternal(href: string): void;
  onOpenSource?:
    | ((
        source: SourceReference,
        phrase: string | null,
        quoteFormat?: 'markdown',
        location?: PassageLocation,
      ) => void)
    | undefined;
  onReviewTurnChange?: ((review: AgentTurnChangeReview) => void) | undefined;
  projectPathFor?: ((path: string) => string | null) | undefined;
  sourceFor?: ((path: string) => SourceReference | null) | undefined;
  /** When the prompt a closing reply answers was sent, for the duration. */
  promptAt: number | undefined;
  runtimeUpdate?: AgentRuntimeUpdateView | undefined;
  transientFile?: ((path: string) => File | undefined) | undefined;
}) {
  if (block.kind === 'user') {
    return (
      <UserMessage
        block={block}
        editable={editable}
        now={now}
        onEditPrompt={onEditPrompt}
        onOpenSource={onOpenSource}
        transientFile={transientFile}
      />
    );
  }
  if (block.kind === 'assistant') {
    return (
      <ChatMessage
        actions={closing ? <CopyAction label="Copy response" text={block.text} /> : undefined}
        from="assistant"
        time={
          closing && block.at !== undefined ? replyTimeLabel(block.at, promptAt, now) : undefined
        }
      >
        <span className="sr-only">Agent: </span>
        <AgentMarkdown
          markdown={block.text}
          onOpenExternal={onOpenExternal}
          onOpenSource={onOpenSource}
          sourceFor={sourceFor}
        />
      </ChatMessage>
    );
  }
  if (block.kind === 'thinking') {
    return <p className="text-ui-13 leading-5 text-muted-foreground">{block.text}</p>;
  }
  if (block.kind === 'notice') {
    return (
      <p className="border-l border-border pl-3 text-caption text-muted-foreground">{block.text}</p>
    );
  }
  if (block.kind === 'turn-changes') {
    return (
      <AgentTurnChangesCard
        files={block.files}
        incomplete={block.incomplete}
        onOpenSource={onOpenSource}
        onReviewTurnChange={onReviewTurnChange}
        projectPathFor={projectPathFor}
        sourceFor={sourceFor}
        turnId={block.turnId}
      />
    );
  }
  if (block.kind === 'error') {
    return (
      <TurnFailure
        alternative={alternative?.content}
        block={block}
        modelRefresh={modelRefresh}
        onContinueInNewChat={onContinueInNewChat}
        onRetry={onRetry}
        onSignIn={onSignIn}
        onUpdateApp={onUpdateApp}
        runtimeUpdate={runtimeUpdate}
        signedIn={signedIn}
      />
    );
  }
  const questions = agentQuestions(block.name, block.input);
  return (
    <div data-permission-id={block.status === 'awaiting' ? block.permissionId : undefined}>
      {questions ? (
        <AgentQuestionCard onReply={onPermission} questions={questions} tool={block} />
      ) : (
        <AgentPermissionCard
          canSwitchToTurbo={canSwitchToTurbo}
          onReply={onPermission}
          projectPathFor={projectPathFor}
          tool={block}
        />
      )}
    </div>
  );
});

export const AgentTranscript = memo(function AgentTranscript({
  activeTurn,
  alternative,
  blocks,
  canFoldProcess,
  canSwitchToTurbo,
  disclosureScope,
  onProcessToggle,
  focusBlockId,
  modelRefresh,
  onEditPrompt,
  onOpenExternal,
  onOpenSource,
  onPermission,
  onContinueInNewChat,
  onRetry,
  onSignIn,
  onUpdateApp,
  onReviewTurnChange,
  pending = NO_PENDING,
  projectPathFor,
  retryStatus,
  runtimeUpdate,
  signedIn,
  sourceFor,
  stopped = false,
  transientFile,
}: TranscriptDecisions & {
  activeTurn: boolean;
  blocks: AgentTranscriptBlock[];
  canFoldProcess?: (() => boolean) | undefined;
  canSwitchToTurbo?: boolean | undefined;
  disclosureScope?: object | undefined;
  onProcessToggle?: (() => void) | undefined;
  /** Preparing requests and follow-ups the runtime has not read yet. They
   *  wait, dimmed, until accepted into the transcript. */
  pending?: readonly PendingFollowUp[] | undefined;
  focusBlockId?: string | undefined;
  /** Reads the hosted models again, offered on a turn refused because the
   *  chosen model's configuration changed. Absent where no hosted list exists. */
  modelRefresh?: AgentModelRefreshView | undefined;
  /** Takes a sent prompt back into the composer. Absent when there is no
   *  composer to take it, so no edit control renders. */
  onEditPrompt?: ((blockId: string) => void) | undefined;
  onOpenExternal(href: string): void;
  /** Opens a file the Agent changed beside the chat, without selecting it
   *  on the Agent's behalf. */
  onOpenSource?:
    | ((
        source: SourceReference,
        phrase: string | null,
        quoteFormat?: 'markdown',
        location?: PassageLocation,
      ) => void)
    | undefined;
  /** Opens what a turn changed in one file as a review inside the document. */
  onReviewTurnChange?: ((review: AgentTurnChangeReview) => void) | undefined;
  /** Live retry state while the runtime waits to resend a failed model call. */
  retryStatus?: AgentTurnRetryStatus | null | undefined;
  /** The in-place update of the conversation's runtime, offered on a turn
   *  the runtime was too old for. Absent where nothing can run one. */
  runtimeUpdate?: AgentRuntimeUpdateView | undefined;
  /** A touched path's place in the project, listed or not, for its label. */
  projectPathFor?: ((path: string) => string | null) | undefined;
  /** The workspace source behind a changed path, or null when it is not one. */
  sourceFor?: ((path: string) => SourceReference | null) | undefined;
  /** The latest turn stopped before completing and carries no error card. */
  stopped?: boolean | undefined;
  /** The File behind a sent upload, when this session still holds it. */
  transientFile?: ((path: string) => File | undefined) | undefined;
}) {
  const { hiddenCount, showEarlier } = useTranscriptPage(blocks, focusBlockId);
  // The ask's card leaves the transcript on decision, so focus follows the
  // decided tool into the activity group that now holds it.
  const [decidedToolId, setDecidedToolId] = useState<string | null>(null);
  const decide = useCallback(
    (...decision: Parameters<typeof onPermission>) => {
      const accepted = onPermission(...decision);
      if (accepted) setDecidedToolId(decision[0]);
      return accepted;
    },
    [onPermission],
  );
  const visibleBlocks = useMemo(() => blocks.slice(hiddenCount), [blocks, hiddenCount]);
  const groups = useMemo(() => transcriptGroups(visibleBlocks), [visibleBlocks]);
  const turns = useMemo(() => transcriptTurns(groups), [groups]);
  const localDisclosureScope = useMemo(() => ({}), []);
  const closing = useMemo(() => closingReplies(blocks, activeTurn), [activeTurn, blocks]);
  // Only the latest prompt can be edited, and only once its turn has settled;
  // an earlier one would resend into a conversation that has moved on.
  const editableId = onEditPrompt && !activeTurn ? latestUserBlock(blocks)?.id : undefined;
  // Time labels refresh with the transcript, not with every render above it.
  // They only compare local days, so the start of today keeps every settled
  // block's props equal while a reply streams in.
  const { dayBreaks, now } = useMemo(
    () => ({
      dayBreaks: transcriptDayBreaks(visibleBlocks),
      now: startOfLocalDay(Date.now()).getTime(),
    }),
    [visibleBlocks],
  );
  // While a turn runs, the group that closes the transcript narrates it in its
  // own header, and a decision card speaks for itself. The indicator stands in
  // only when neither of those is there to say the work is still moving.
  const tailGroup = groups.at(-1);
  const liveGroup =
    tailGroup?.kind === 'activity' && visibleActivitySteps(tailGroup.steps).length > 0
      ? tailGroup
      : null;
  const tail = blocks.at(-1);
  const narrated = liveGroup !== null || (tail?.kind === 'tool' && tail.status === 'awaiting');
  const lastTurn = turns.at(-1);
  const lastTurnFinal = lastTurn?.finalId
    ? blocks.find((block) => block.id === lastTurn.finalId)
    : undefined;
  const showStopped =
    !activeTurn &&
    stopped &&
    lastTurn !== undefined &&
    !lastTurn.completed &&
    tail?.kind !== 'error' &&
    tail?.kind !== 'notice' &&
    (lastTurnFinal === undefined ||
      (lastTurnFinal.kind === 'assistant' && lastTurnFinal.turnOutcome === 'stopped'));
  const renderGroup = useCallback(
    (group: TranscriptGroup, suppressChangedFiles = false) =>
      group.kind === 'activity' ? (
        <AgentActivityGroup
          focusToolId={decidedToolId}
          key={group.id}
          live={activeTurn && group === liveGroup}
          onOpenSource={onOpenSource}
          projectPathFor={projectPathFor}
          sourceFor={sourceFor}
          steps={group.steps}
          suppressChangedFiles={suppressChangedFiles}
        />
      ) : (
        <Fragment key={group.id}>
          {group.kind === 'user' && group.at !== undefined && dayBreaks.has(group.id) && (
            <DayDivider at={group.at} now={now} />
          )}
          <div
            className="flex min-w-0 flex-col"
            data-notification-block-id={group.id}
            tabIndex={-1}
          >
            <TranscriptBlock
              block={group}
              alternative={group.id === alternative?.blockId ? alternative : undefined}
              canSwitchToTurbo={canSwitchToTurbo}
              closing={closing.has(group.id)}
              editable={group.id === editableId}
              modelRefresh={modelRefresh}
              now={now}
              onEditPrompt={onEditPrompt}
              onOpenExternal={onOpenExternal}
              onOpenSource={onOpenSource}
              onReviewTurnChange={onReviewTurnChange}
              projectPathFor={projectPathFor}
              sourceFor={sourceFor}
              onPermission={decide}
              onContinueInNewChat={onContinueInNewChat}
              onRetry={onRetry}
              onSignIn={onSignIn}
              onUpdateApp={onUpdateApp}
              promptAt={closing.get(group.id)}
              runtimeUpdate={runtimeUpdate}
              signedIn={signedIn}
              transientFile={transientFile}
            />
          </div>
        </Fragment>
      ),
    [
      activeTurn,
      alternative,
      canSwitchToTurbo,
      closing,
      dayBreaks,
      decide,
      decidedToolId,
      editableId,
      liveGroup,
      modelRefresh,
      now,
      onContinueInNewChat,
      onEditPrompt,
      onOpenExternal,
      onOpenSource,
      onRetry,
      onReviewTurnChange,
      onSignIn,
      onUpdateApp,
      projectPathFor,
      runtimeUpdate,
      signedIn,
      sourceFor,
      transientFile,
    ],
  );
  return (
    <>
      {hiddenCount > 0 && (
        <Button className="mx-auto" onClick={showEarlier} size="compact" variant="ghost">
          Show earlier messages
        </Button>
      )}
      {turns.map((turn, index) => {
        const hasTurnChanges = turn.groups.some((group) => group.kind === 'turn-changes');
        return (
          <TurnProcess
            canFold={canFoldProcess}
            completed={turn.completed && !(activeTurn && index === turns.length - 1)}
            finalId={turn.finalId}
            focusBlockId={focusBlockId}
            groups={turn.groups}
            id={turn.id}
            key={turn.id}
            onToggle={onProcessToggle}
            renderGroup={renderGroup}
            scope={disclosureScope ?? localDisclosureScope}
            suppressChangedFiles={hasTurnChanges}
          />
        );
      })}
      {activeTurn && retryStatus ? (
        <RetryStatusIndicator
          key={`${retryStatus.attempt ?? 0}:${retryStatus.nextAt ?? 'static'}`}
          retry={retryStatus}
        />
      ) : activeTurn && !(tail?.kind === 'tool' && tail.status === 'awaiting') ? (
        <WaitingTurnIndicator progressKey={activeTurnProgressKey(blocks)} showInitial={!narrated} />
      ) : (
        showStopped && (
          <p
            className="border-l border-border pl-3 text-caption text-muted-foreground"
            role="status"
          >
            Stopped
          </p>
        )
      )}
      {pending.map((prompt) => (
        <div className="flex min-w-0 flex-col opacity-60" key={prompt.id}>
          <span className="sr-only">Not read yet. </span>
          <UserMessage
            block={{
              ...(prompt.context.length > 0 ? { context: prompt.context } : {}),
              id: prompt.id,
              kind: 'user',
              text: prompt.text,
            }}
            editable={false}
            now={now}
            onOpenSource={onOpenSource}
            transientFile={transientFile}
          />
        </div>
      ))}
    </>
  );
});
