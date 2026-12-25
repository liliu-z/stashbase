import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { AgentRuntime } from '@/features/settings/domain/agent-catalog';
import {
  describeRuntime,
  type AgentRuntimeAction,
} from '@/features/settings/domain/agent-runtime-status';
import { SettingsRow } from '@/features/settings/ui/rows';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { AGENT_ICONS } from '@/shared/brand/agent-icons';
import { agentPlanHint } from '@/shared/domain/agent-plan';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureNotice } from '@/shared/ui/failure-notice';
import { SignInPageLink, SignInTerminalFallback } from '@/shared/ui/sign-in-page-link';

export interface RuntimeRowProps {
  runtime: AgentRuntime;
  /** This runtime has a preparation command of its own in flight. */
  busy: boolean;
  /** Optional status line override when an external owner (such as account sign-in)
   *  narrates what this row waits on. */
  descriptionOverride?: string | undefined;
  /** Optional supplementary notices (such as an account sign-in link or failure). */
  extra?: ReactNode;
  /** A failed install, sign-in, or reset stays on the row: a busy spinner that
   *  simply disappeared would contradict the truthful-loading requirement this
   *  panel owns. */
  failure: FailureView | null;
  onAction: (action: AgentRuntimeAction, runtime: AgentRuntime) => void;
  /** Opens the provider's sign-in page in the reader's browser. */
  onOpenSignIn: (url: string) => void;
  /** Optional observer for manual link/command copy recovery actions. */
  onCopySignInLink?: (() => void) | undefined;
  onCopySignInCommand?: (() => void) | undefined;
  /** Stops waiting on this runtime's browser sign-in. */
  onStop: (runtime: AgentRuntime) => void;
  /** Optional trailing control override for runtimes whose primary action is
   *  owned outside native runtime preparation (e.g., StashBase account). */
  trailOverride?: ReactNode;
}

/** One agent runtime: what it is, where its preparation stands, and the single
 *  action that applies right now. Work that is running keeps the name of the
 *  action that started it beside its spinner; what it waits for is the detail
 *  line, never the button. */
export function RuntimeRow({
  runtime,
  busy,
  descriptionOverride,
  extra,
  failure,
  onAction,
  onOpenSignIn,
  onCopySignInLink,
  onCopySignInCommand,
  onStop,
  trailOverride,
}: RuntimeRowProps) {
  const display = describeRuntime(runtime, busy);
  const shape = useShape();
  const Icon = AGENT_ICONS[runtime.id];
  const { action, description, working } = display;
  const shownDescription = descriptionOverride ?? description;
  /** Nothing here is usable until preparation reaches `ready`. An unusable row
   *  recedes; it does not turn red. A failure the reader can act on says so in
   *  its own sentence and offers the action that clears it. */
  const ready = display.stage === 'ready';
  const showPlanHint =
    !descriptionOverride &&
    !ready &&
    ((runtime.preparation.kind === 'idle' && !runtime.installed) ||
      (runtime.preparation.kind === 'failed' &&
        runtime.preparation.failure.refusal === 'authentication-required'));
  const planHint = showPlanHint ? agentPlanHint(runtime.id) : null;
  const signInUrl =
    runtime.preparation.kind === 'running' ? runtime.preparation.signInUrl : undefined;
  const signInCommand =
    runtime.preparation.kind === 'running' && runtime.preparation.stage === 'authenticate'
      ? runtime.preparation.signInCommand
      : undefined;

  return (
    <SettingsRow
      as="li"
      detail={
        <span className="wrap-anywhere whitespace-pre-wrap">
          {shownDescription}
          {planHint && <span className="mt-0.5 block text-muted-foreground">{planHint}</span>}
        </span>
      }
      lead={
        <span
          className={cn(
            'flex size-8 items-center justify-center border border-border',
            ready ? 'text-foreground' : 'text-muted-foreground',
            shape.chip,
          )}
        >
          <Icon aria-hidden="true" className="size-4" strokeWidth={1.5} />
        </span>
      }
      title={runtime.label}
      titleTone={ready ? 'default' : 'muted'}
      trail={
        trailOverride !== undefined ? (
          trailOverride
        ) : working ? (
          <div className="flex items-center gap-2">
            <Button loading size="compact" variant="tertiary">
              {working.label}
            </Button>
            {working.stoppable && (
              <Button onClick={() => onStop(runtime)} size="compact" variant="ghost">
                Cancel
              </Button>
            )}
          </div>
        ) : action ? (
          <Button onClick={() => onAction(action, runtime)} size="compact" variant="tertiary">
            {action.label}
          </Button>
        ) : null
      }
    >
      {signInUrl && (
        <SignInPageLink
          className="mt-1"
          url={signInUrl}
          onCopy={onCopySignInLink}
          onOpen={onOpenSignIn}
        />
      )}
      {signInCommand && (
        <SignInTerminalFallback
          className="mt-1"
          command={signInCommand}
          onCopy={onCopySignInCommand}
        />
      )}
      {failure && (
        <FailureNotice className="mt-1 wrap-anywhere whitespace-pre-wrap" failure={failure} />
      )}
      {extra}
    </SettingsRow>
  );
}
