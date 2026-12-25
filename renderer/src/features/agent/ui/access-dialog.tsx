/** The first-send access gate: one question, the action that answers it, and
 *  the way out. */
import { ChevronRight, LoaderCircle } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Disclosure } from '@/components/ui/disclosure';
import {
  agentLabel,
  DEFAULT_AGENT_ID,
  type AgentPreparation,
} from '@/features/agent/domain/agent-catalog';
import type { AgentId } from '@/features/agent/domain/session';
import { durationLabel } from '@/features/agent/domain/time';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { agentPaidPlanFallback, agentPlanSentence } from '@/shared/domain/agent-plan';
import { FailureLine } from '@/shared/ui/failure-notice';
import { SignInPageLink, SignInTerminalFallback } from '@/shared/ui/sign-in-page-link';

function gateCopy(
  agent: AgentId,
  needsSignIn: boolean,
  needsProviderReset: boolean,
): {
  action: string;
  description: string;
  title: string;
  waiting: string | null;
} {
  const label = agentLabel(agent);
  if (agent === DEFAULT_AGENT_ID)
    return {
      action: 'Sign in',
      description: 'Runs on free monthly Agent credits.',
      title: 'Sign in to use the StashBase Agent',
      waiting: null,
    };
  if (needsProviderReset)
    return {
      action: 'Switch to Google sign-in',
      description: `Removes "modelProvider" from ${label} settings and opens Google sign-in in your browser.`,
      title: `Switch ${label} to Google sign-in`,
      waiting: `Switching ${label} to Google sign-in…`,
    };
  const planSentence = agentPlanSentence(agent);
  if (needsSignIn)
    return {
      action: 'Sign in',
      description: planSentence
        ? `Opens sign-in in your browser. ${planSentence}`
        : 'Opens sign-in in your browser.',
      title: `Sign in to ${label}`,
      waiting: `Checking ${label} sign-in…`,
    };
  return {
    action: 'Connect',
    description: planSentence
      ? `Installs and signs in via your browser. ${planSentence}`
      : 'Installs and signs in via your browser.',
    title: `Connect ${label}`,
    waiting: `Connecting ${label}…`,
  };
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="shrink-0 text-muted-foreground tabular-nums">
      {durationLabel(now - since)}
    </span>
  );
}

function PreparationStatus({
  fallback,
  preparation,
  startedAt,
  onOpenSignIn,
  onCopySignInLink,
  onCopySignInCommand,
  onStopWaiting,
}: {
  fallback: string;
  preparation: AgentPreparation | null;
  startedAt: number | null;
  onOpenSignIn(url: string): void;
  onCopySignInLink?: (() => void) | undefined;
  onCopySignInCommand?: (() => void) | undefined;
  onStopWaiting: (() => void) | undefined;
}) {
  const shape = useShape();
  const signInUrl = preparation?.signInUrl;
  const signInCommand = preparation?.step === 'sign-in' ? preparation.signInCommand : undefined;
  const canStop = preparation?.step === 'sign-in' && Boolean(onStopWaiting);
  return (
    <div
      className={cn(
        'flex flex-col gap-2 border border-border px-3.5 py-3 text-caption',
        shape.panel,
      )}
    >
      <div className="flex items-start gap-2.5">
        <LoaderCircle
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
        />
        <p className="min-w-0 flex-1 wrap-anywhere text-foreground" role="status">
          {preparation?.note ?? fallback}
        </p>
        {startedAt !== null && <Elapsed since={startedAt} />}
      </div>
      {signInUrl && (
        <SignInPageLink
          className="pl-6.5"
          url={signInUrl}
          onCopy={onCopySignInLink}
          onOpen={onOpenSignIn}
        />
      )}
      {signInCommand && (
        <SignInTerminalFallback
          className="pl-6.5"
          command={signInCommand}
          onCopy={onCopySignInCommand}
        />
      )}
      <div className="flex items-center justify-between gap-2 pl-6.5">
        <p className="text-muted-foreground">Your message sends once ready.</p>
        {canStop && onStopWaiting && (
          <Button onClick={onStopWaiting} size="compact" variant="tertiary">
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

const MESSAGE_KEPT = 'Your message was kept.';

function parseAccessFailure(failure: string): {
  details: string | null;
  kept: boolean;
  summary: string;
} {
  const parts = failure
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const kept = parts.at(-1) === MESSAGE_KEPT;
  const body = kept ? parts.slice(0, -1) : parts;
  const summary = body[0] ?? 'Could not connect.';
  const details = body.slice(1).join('\n\n') || null;
  return { details, kept, summary };
}

export function AgentAccessDialog({
  open,
  agent,
  needsSignIn = false,
  needsProviderReset = false,
  working,
  startedAt = null,
  preparation = null,
  failure,
  onConfirm,
  onCancel,
  alternative,
  alternativePrimary = false,
  onOpenMcpSettings,
  onOpenSignIn,
  onCopySignInLink,
  onCopySignInCommand,
  onStopWaiting,
}: {
  open: boolean;
  agent: AgentId;
  needsSignIn?: boolean;
  needsProviderReset?: boolean;
  working: boolean;
  startedAt?: number | null;
  preparation?: AgentPreparation | null;
  failure: string | null;
  onConfirm(): void;
  onCancel(): void;
  alternative?: ReactNode;
  alternativePrimary?: boolean;
  onOpenMcpSettings?: (() => void) | undefined;
  onOpenSignIn(url: string): void;
  onCopySignInLink?: (() => void) | undefined;
  onCopySignInCommand?: (() => void) | undefined;
  onStopWaiting?: () => void;
}) {
  const shape = useShape();
  const copy = gateCopy(agent, needsSignIn, needsProviderReset);
  const label = agentLabel(agent);
  const detailsKey = `${open ? '1' : '0'}:${failure ?? ''}`;
  const [prevDetailsKey, setPrevDetailsKey] = useState(detailsKey);
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();

  if (prevDetailsKey !== detailsKey) {
    setPrevDetailsKey(detailsKey);
    setShowDetails(false);
  }

  const parsedFailure = failure ? parseAccessFailure(failure) : null;
  const showFailureState = Boolean(parsedFailure && !working && !needsProviderReset);
  const title = showFailureState ? `Couldn’t connect ${label}` : copy.title;
  const description =
    showFailureState && parsedFailure
      ? parsedFailure.kept
        ? `${parsedFailure.summary} ${MESSAGE_KEPT}`
        : parsedFailure.summary
      : copy.description;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent
        initialFocus="panel"
        width={showDetails || (failure && needsProviderReset) ? 'wide' : 'narrow'}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain"
      >
        <DialogHeader className="pr-8">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
        </DialogHeader>
        {working && copy.waiting !== null && (
          <PreparationStatus
            fallback={copy.waiting}
            preparation={preparation}
            startedAt={startedAt}
            onCopySignInCommand={onCopySignInCommand}
            onCopySignInLink={onCopySignInLink}
            onOpenSignIn={onOpenSignIn}
            onStopWaiting={onStopWaiting}
          />
        )}
        {showFailureState && parsedFailure && (
          <div className="mt-1 flex flex-col gap-2">
            <span className="sr-only" role="status">
              {description}
            </span>
            {parsedFailure.details && (
              <>
                <button
                  aria-controls={detailsId}
                  aria-expanded={showDetails}
                  className={focusRing(
                    cn(
                      'flex cursor-pointer items-center gap-1 self-start text-caption text-muted-foreground outline-none hover:text-foreground',
                      shape.item,
                    ),
                  )}
                  onClick={() => setShowDetails((current) => !current)}
                  type="button"
                >
                  <ChevronRight
                    aria-hidden
                    className={cn(
                      'size-3.5 transition-transform duration-fast',
                      showDetails && 'rotate-90',
                    )}
                  />
                  <span>{showDetails ? 'Hide details' : 'Show details'}</span>
                </button>
                <Disclosure id={detailsId} open={showDetails}>
                  <FailureLine
                    announce={false}
                    className="wrap-anywhere whitespace-pre-wrap"
                    tone="capability"
                  >
                    {parsedFailure.details}
                  </FailureLine>
                </Disclosure>
              </>
            )}
          </div>
        )}
        {failure && needsProviderReset && !working && (
          <FailureLine className="mt-1 wrap-anywhere whitespace-pre-wrap" tone="capability">
            {failure}
          </FailureLine>
        )}
        <DialogFooter>
          <Button onClick={onCancel} variant="tertiary">
            {showFailureState ? 'Cancel' : 'Not now'}
          </Button>
          <Button
            loading={working}
            onClick={() => onConfirm()}
            variant={!working && alternative && alternativePrimary ? 'tertiary' : 'primary'}
          >
            {showFailureState ? 'Retry' : copy.action}
          </Button>
        </DialogFooter>
        {!working && (alternative || agentPaidPlanFallback(agent)) && (
          <div className="mt-4 flex flex-col gap-2.5 border-t border-border/60 pt-4">
            {agentPaidPlanFallback(agent) && (
              <p className="text-caption text-muted-foreground">{agentPaidPlanFallback(agent)}</p>
            )}
            {alternative}
            {agent === 'claude' && onOpenMcpSettings && (
              <Button className="w-full" onClick={onOpenMcpSettings} variant="tertiary">
                Set up MCP for Claude Desktop
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
