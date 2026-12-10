/** Approval card for one tool call awaiting user permission, with
 *  plain-language command summaries, collapsible command inspection, and
 *  an immediate switch to Turbo mode. */
import { ChevronRight, CircleAlert, Zap } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import type { AgentPermissionDecision } from '@/features/agent/domain/session-command';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

import { AgentToolPayload } from './activity';
import { AgentDecisionCard, AgentDecisionStatus } from './decision-card';
import {
  agentCommandApproval,
  agentPermissionTitle,
  agentSessionApprovalCopy,
  type AgentCommandSummary,
  type AgentToolBlock,
} from './tool-presentation';

function AgentCommandDetails({ summary }: { summary: AgentCommandSummary }) {
  const shape = useShape();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className="mt-1.5 pl-6 text-ui-12 text-muted-foreground">
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className={cn(
          'group -ml-1 inline-flex max-w-full cursor-pointer items-center gap-1 px-1 py-0.5 text-left text-ui-12 leading-5 text-muted-foreground transition-colors duration-fast outline-none hover:text-foreground',
          shape.item,
          focusRing(),
        )}
        onClick={() => setOpen((value) => !value)}
        title={open ? 'Hide command' : 'Show command'}
        type="button"
      >
        <ChevronRight
          aria-hidden
          className={cn(
            'size-3 shrink-0 transition-transform duration-fast motion-reduce:transition-none',
            open && 'rotate-90',
          )}
          strokeWidth={1.5}
        />
        <span className="min-w-0 break-words">
          {summary.parts.map((part) =>
            part.kind === 'path' ? (
              <code
                className={cn(
                  'mx-0.5 bg-hover px-1 py-px font-mono text-ui-11 text-foreground/80 transition-colors duration-fast group-hover:bg-active group-hover:text-foreground',
                  shape.glyph,
                )}
                key={part.key}
              >
                {part.value}
              </code>
            ) : (
              <span key={part.key}>{part.value}</span>
            ),
          )}
        </span>
      </button>
      <Disclosure id={panelId} open={open}>
        <pre
          aria-label="Command details"
          className="mt-1.5 max-h-60 overflow-auto pl-4 font-mono leading-5 break-words whitespace-pre-wrap text-foreground/85 select-text"
        >
          {summary.command}
        </pre>
        {summary.cwd && (
          <p className="mt-1 pl-4 font-mono text-ui-11 text-muted-foreground select-text">
            in {summary.cwd}
          </p>
        )}
      </Disclosure>
    </div>
  );
}

export function AgentPermissionCard({
  canSwitchToTurbo = false,
  tool,
  onReply,
  projectPathFor,
}: {
  canSwitchToTurbo?: boolean | undefined;
  tool: AgentToolBlock;
  projectPathFor?: ((path: string) => string | null) | undefined;
  onReply(
    toolUseId: string,
    permissionId: string,
    allow: boolean,
    decision?: AgentPermissionDecision,
  ): boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const permissionId = tool.permissionId;
  const sessionCopy = agentSessionApprovalCopy(tool.name);
  const commandSummary = agentCommandApproval(tool, projectPathFor);
  const scopes = tool.approvalScopes ?? [];
  const chatScope = scopes.find((scope) => scope === 'session' || scope === 'session-commands');
  const extraScopes = scopes.filter((scope) => scope !== chatScope);
  const reply = (allow: boolean, decision?: AgentPermissionDecision) => {
    if (!permissionId) return;
    const accepted = decision
      ? onReply(tool.id, permissionId, allow, decision)
      : onReply(tool.id, permissionId, allow);
    if (!accepted) return;
    requestAnimationFrame(() => headingRef.current?.focus());
  };
  return (
    <AgentDecisionCard
      heading={agentPermissionTitle(tool, projectPathFor)}
      headingRef={headingRef}
      icon={CircleAlert}
    >
      {commandSummary ? (
        <AgentCommandDetails summary={commandSummary} />
      ) : (
        <AgentToolPayload indent={false} projectPathFor={projectPathFor} tool={tool} />
      )}
      {permissionId && tool.approvalScopes?.includes('session-commands') && (
        <p className="mt-2 pl-6 text-ui-12 leading-5 text-muted-foreground">
          Session approval allows all commands, including file changes and network access. It resets
          when you change permission mode or reopen this chat.
        </p>
      )}
      {permissionId && tool.approvalScopes?.includes('always') && (
        <p className="mt-2 pl-6 text-ui-12 leading-5 text-muted-foreground">
          Applies to this permission. Individual actions can still require approval.
        </p>
      )}
      {permissionId ? (
        <div className="mt-4 flex flex-row-reverse flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button onClick={() => reply(false)} size="compact" variant="ghost">
              Reject
            </Button>
            {extraScopes.map((scope) => (
              <Button
                key={scope}
                onClick={() => reply(true, { scope })}
                size="compact"
                variant="tertiary"
              >
                Always allow
              </Button>
            ))}
            {chatScope ? (
              <>
                <Button onClick={() => reply(true)} size="compact" variant="tertiary">
                  Allow once
                </Button>
                <Button
                  onClick={() => reply(true, { scope: chatScope })}
                  size="compact"
                  title={
                    chatScope === 'session'
                      ? sessionCopy.title
                      : 'Allows all commands without asking again in this chat.'
                  }
                >
                  {chatScope === 'session' ? sessionCopy.label : 'Allow commands'}
                </Button>
              </>
            ) : (
              <Button onClick={() => reply(true)} size="compact">
                Allow
              </Button>
            )}
          </div>
          {canSwitchToTurbo && (
            <Button
              className="mr-auto -ml-2.5 text-decision hover:text-decision"
              leadingIcon={Zap}
              onClick={() => reply(true, { switchToTurbo: true })}
              size="compact"
              title="Switch to Turbo mode: run actions without asking. Protected directories (.git, .stashbase) stay blocked."
              variant="ghost"
            >
              Never ask (Turbo)
            </Button>
          )}
        </div>
      ) : (
        <AgentDecisionStatus status={tool.status} />
      )}
    </AgentDecisionCard>
  );
}
