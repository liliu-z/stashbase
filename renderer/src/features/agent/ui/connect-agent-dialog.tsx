/**
 * Connect an external agent from the Chat provider menu: Antigravity (free
 * Google Gemini agent) first, followed by paid-plan native agents, with
 * in-place installation/sign-in progress and targeted recovery when a user
 * cancels or fails against a subscription wall.
 */
import { ChevronRight, LoaderCircle } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Disclosure } from '@/components/ui/disclosure';
import type { Agent, AgentPreparation } from '@/features/agent/domain/agent-catalog';
import { durationLabel } from '@/features/agent/domain/time';
import type { ConnectAgentFailure } from '@/features/agent/hooks/use-connect-agent';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { AGENT_ICONS } from '@/shared/brand/agent-icons';
import {
  agentPaidPlanFallback,
  agentPlanHint,
  type ExternalAgentId,
} from '@/shared/domain/agent-plan';
import { FailureLine } from '@/shared/ui/failure-notice';
import { SignInPageLink, SignInTerminalFallback } from '@/shared/ui/sign-in-page-link';

const MESSAGE_KEPT = 'Your message was kept.';

function parseFailure(message: string): { details: string | null; summary: string } {
  const parts = message
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== MESSAGE_KEPT);
  return {
    summary: parts[0] ?? 'Could not connect.',
    details: parts.slice(1).join('\n\n') || null,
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

function rowActionLabel(agent: Agent, failed: boolean, resetProvider: boolean): string {
  if (resetProvider || agent.setupFailure?.retryAction === 'reset-provider') {
    return 'Switch to Google';
  }
  if (failed) return 'Retry';
  if (agent.needsSignIn) return 'Sign in';
  return 'Connect';
}

export function ConnectAgentDialog({
  open,
  candidates,
  connecting,
  stopping,
  startedAt,
  preparation,
  stoppedAgent,
  failure,
  canUseStashBase,
  onClose,
  onConnect,
  onStopWaiting,
  onUseStashBase,
  onOpenMcpSettings,
  onOpenSignIn,
  onCopySignInLink,
  onCopySignInCommand,
}: {
  open: boolean;
  candidates: readonly Agent[];
  connecting: ExternalAgentId | null;
  stopping: boolean;
  startedAt: number | null;
  preparation: AgentPreparation | null;
  stoppedAgent: ExternalAgentId | null;
  failure: ConnectAgentFailure | null;
  canUseStashBase: boolean;
  onClose(): void;
  onConnect(id: ExternalAgentId): void;
  onStopWaiting(): void;
  onUseStashBase(): void;
  onOpenMcpSettings?: (() => void) | undefined;
  onOpenSignIn(agent: ExternalAgentId, url: string): void;
  onCopySignInLink?: ((agent: ExternalAgentId) => void) | undefined;
  onCopySignInCommand?: ((agent: ExternalAgentId) => void) | undefined;
}) {
  const shape = useShape();
  const detailsKey = `${open ? '1' : '0'}:${failure?.agent ?? ''}:${failure?.text ?? ''}`;
  const [prevDetailsKey, setPrevDetailsKey] = useState(detailsKey);
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();

  if (prevDetailsKey !== detailsKey) {
    setPrevDetailsKey(detailsKey);
    setShowDetails(false);
  }

  const parsedFailure = failure ? parseFailure(failure.text) : null;
  const fallbackAgent = failure?.agent ?? stoppedAgent;
  const fallbackNote = !connecting && fallbackAgent ? agentPaidPlanFallback(fallbackAgent) : null;
  const busy = connecting !== null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        initialFocus="panel"
        width="wide"
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain"
      >
        <DialogHeader className="pr-8">
          <DialogTitle>Connect an agent</DialogTitle>
          <DialogDescription>
            Use an external agent in Chat. Already installed agents appear automatically.
          </DialogDescription>
        </DialogHeader>

        <ul className="mt-4 flex flex-col gap-2">
          {candidates.map((agent) => {
            if (agent.id === 'stashbase') return null;
            const externalId: ExternalAgentId = agent.id;
            const Icon = AGENT_ICONS[externalId];
            const isConnecting = connecting === externalId;
            const isFailed = failure?.agent === externalId && !isConnecting;
            const isStopped = stoppedAgent === externalId && !isConnecting;
            const resetProvider = isFailed && failure.resetProvider;
            const planHint = agentPlanHint(externalId);
            const signInUrl = isConnecting ? preparation?.signInUrl : undefined;
            const signInCommand =
              isConnecting && preparation?.step === 'sign-in'
                ? preparation.signInCommand
                : undefined;
            const canStop = isConnecting && !stopping && preparation?.step === 'sign-in';

            return (
              <li
                className={cn(
                  'flex flex-col gap-2.5 border border-border px-3.5 py-3',
                  shape.panel,
                )}
                key={externalId}
              >
                <div className="flex items-center gap-3">
                  <span
                    className={cn(
                      'flex size-8 shrink-0 items-center justify-center border border-border text-foreground',
                      shape.chip,
                    )}
                  >
                    <Icon aria-hidden="true" className="size-4" strokeWidth={1.5} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-body font-medium text-foreground">{agent.label}</p>
                    {planHint && <p className="text-caption text-muted-foreground">{planHint}</p>}
                  </div>
                  <Button
                    disabled={busy && !isConnecting}
                    loading={isConnecting}
                    onClick={() => onConnect(externalId)}
                    size="compact"
                    variant={externalId === 'antigravity' && !busy ? 'primary' : 'tertiary'}
                  >
                    {rowActionLabel(agent, isFailed, resetProvider)}
                  </Button>
                </div>

                {isConnecting && (
                  <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5 text-caption">
                    <div className="flex items-start gap-2">
                      <LoaderCircle
                        aria-hidden="true"
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
                      />
                      <p className="min-w-0 flex-1 wrap-anywhere text-foreground" role="status">
                        {stopping
                          ? `Cancelling ${agent.label} sign-in…`
                          : (preparation?.note ??
                            (agent.needsSignIn
                              ? `Checking ${agent.label} sign-in…`
                              : `Connecting ${agent.label}…`))}
                      </p>
                      {startedAt !== null && <Elapsed since={startedAt} />}
                    </div>
                    {signInUrl && (
                      <SignInPageLink
                        className="pl-6"
                        url={signInUrl}
                        onCopy={onCopySignInLink ? () => onCopySignInLink(externalId) : undefined}
                        onOpen={(url) => onOpenSignIn(externalId, url)}
                      />
                    )}
                    {signInCommand && (
                      <SignInTerminalFallback
                        className="pl-6"
                        command={signInCommand}
                        onCopy={
                          onCopySignInCommand ? () => onCopySignInCommand(externalId) : undefined
                        }
                      />
                    )}
                    {canStop && (
                      <div className="flex justify-end">
                        <Button onClick={onStopWaiting} size="compact" variant="tertiary">
                          Cancel
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {isStopped && (
                  <p className="text-caption text-muted-foreground" role="status">
                    Sign-in cancelled.
                  </p>
                )}

                {isFailed && parsedFailure && (
                  <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2 text-caption">
                    <p className="wrap-anywhere text-foreground" role="status">
                      {parsedFailure.summary}
                    </p>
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
              </li>
            );
          })}
        </ul>

        {fallbackNote && (
          <div
            className={cn(
              'mt-3 flex flex-col gap-2 border border-border px-3.5 py-3 text-caption text-muted-foreground',
              shape.panel,
            )}
          >
            <p className="text-foreground">{fallbackNote}</p>
            <div className="flex flex-wrap items-center gap-2">
              {canUseStashBase && (
                <Button onClick={onUseStashBase} size="compact" variant="tertiary">
                  Use StashBase Agent
                </Button>
              )}
              {fallbackAgent === 'claude' && onOpenMcpSettings && (
                <Button onClick={onOpenMcpSettings} size="compact" variant="tertiary">
                  Set up MCP
                </Button>
              )}
            </div>
          </div>
        )}

        {onOpenMcpSettings && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3 text-caption text-muted-foreground">
            <span>Free Claude account? Use it in Claude Desktop via MCP.</span>
            <button
              className={focusRing(
                cn(
                  'cursor-pointer font-medium text-foreground underline underline-offset-4 outline-none hover:text-foreground/80',
                  shape.item,
                ),
              )}
              onClick={onOpenMcpSettings}
              type="button"
            >
              Set up MCP
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
