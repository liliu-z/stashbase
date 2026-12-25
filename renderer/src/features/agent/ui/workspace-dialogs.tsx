/** Access and external-agent connect dialogs mounted beside the Chat workspace. */
import type { ReactNode } from 'react';

import type { AgentSessionRuntime } from '@/features/agent/application/session-runtime';
import type { AgentWorkspaceRuntime } from '@/features/agent/application/workspace-runtime';
import { DEFAULT_AGENT_ID, type Agent } from '@/features/agent/domain/agent-catalog';
import type { AgentPreparation } from '@/features/agent/domain/agent-catalog';
import type { AgentId } from '@/features/agent/domain/session';
import type { ConnectAgentFailure } from '@/features/agent/hooks/use-connect-agent';
import type { ExternalAgentId } from '@/shared/domain/agent-plan';
import type { AgentSignInBrowserActions } from '@/shared/domain/agent-sign-in';

import { AgentAccessDialog } from './access-dialog';
import { ConnectAgentDialog } from './connect-agent-dialog';

export interface WorkspaceAccessDialogState {
  agent: AgentId;
  open: boolean;
  working: boolean;
  startedAt: number | null;
  preparation: AgentPreparation | null;
  failure: string | null;
  needsSignIn: boolean;
  needsProviderReset: boolean;
  accountRefused: boolean;
  confirm(): Promise<void>;
  cancel(): void;
  stopWaiting(): void;
}

export interface WorkspaceConnectDialogState {
  open: boolean;
  candidates: readonly Agent[];
  connecting: ExternalAgentId | null;
  stopping: boolean;
  startedAt: number | null;
  preparation: AgentPreparation | null;
  stoppedAgent: ExternalAgentId | null;
  failure: ConnectAgentFailure | null;
  close(): void;
  connect(id: ExternalAgentId): Promise<void>;
  stopWaiting(): void;
}

export function AgentWorkspaceDialogs({
  access,
  active,
  activeAgent,
  alternative,
  connectDialog,
  creditOffer,
  onOpenExternal,
  onOpenMcpSettings,
  onSignIn,
  runtime,
  selectedAgent,
  signInBrowser,
}: {
  access: WorkspaceAccessDialogState;
  active: AgentSessionRuntime;
  activeAgent: AgentId;
  alternative: ReactNode;
  connectDialog: WorkspaceConnectDialogState;
  creditOffer?: { kind: 'sign-in' | 'available' | 'exhausted'; label: string } | null | undefined;
  onOpenExternal(href: string): void;
  onOpenMcpSettings?: (() => void) | undefined;
  onSignIn(signal?: AbortSignal): void | Promise<boolean>;
  runtime: AgentWorkspaceRuntime;
  selectedAgent: Agent;
  signInBrowser?: AgentSignInBrowserActions | undefined;
}) {
  return (
    <>
      <AgentAccessDialog
        agent={access.agent}
        alternative={alternative}
        alternativePrimary={
          access.accountRefused || Boolean(selectedAgent.setupFailure?.accountRefused)
        }
        needsSignIn={access.needsSignIn}
        needsProviderReset={access.needsProviderReset}
        open={access.open}
        working={access.working}
        startedAt={access.startedAt}
        preparation={access.preparation}
        failure={access.failure}
        onConfirm={() => void access.confirm()}
        onCancel={access.cancel}
        onCopySignInCommand={() =>
          signInBrowser?.recordCopyAction(
            access.agent,
            'copy_command',
            access.preparation?.signInAttempt?.id,
          )
        }
        onCopySignInLink={() =>
          signInBrowser?.recordCopyAction(
            access.agent,
            'copy_link',
            access.preparation?.signInAttempt?.id,
          )
        }
        onOpenMcpSettings={
          onOpenMcpSettings
            ? () => {
                access.cancel();
                onOpenMcpSettings();
              }
            : undefined
        }
        onOpenSignIn={(url) => {
          if (signInBrowser) {
            void signInBrowser.openManualSignIn(
              access.agent,
              url,
              access.preparation?.signInAttempt?.id,
            );
            return;
          }
          onOpenExternal(url);
        }}
        onStopWaiting={access.stopWaiting}
      />
      <ConnectAgentDialog
        canUseStashBase={Boolean(!creditOffer || creditOffer.kind !== 'exhausted')}
        candidates={connectDialog.candidates}
        connecting={connectDialog.connecting}
        failure={connectDialog.failure}
        open={connectDialog.open}
        preparation={connectDialog.preparation}
        startedAt={connectDialog.startedAt}
        stoppedAgent={connectDialog.stoppedAgent}
        stopping={connectDialog.stopping}
        onClose={connectDialog.close}
        onConnect={(id) => void connectDialog.connect(id)}
        onCopySignInCommand={(id) =>
          signInBrowser?.recordCopyAction(
            id,
            'copy_command',
            connectDialog.preparation?.signInAttempt?.id,
          )
        }
        onCopySignInLink={(id) =>
          signInBrowser?.recordCopyAction(
            id,
            'copy_link',
            connectDialog.preparation?.signInAttempt?.id,
          )
        }
        onOpenMcpSettings={
          onOpenMcpSettings
            ? () => {
                connectDialog.close();
                onOpenMcpSettings();
              }
            : undefined
        }
        onOpenSignIn={(id, url) => {
          if (signInBrowser) {
            void signInBrowser.openManualSignIn(
              id,
              url,
              connectDialog.preparation?.signInAttempt?.id,
            );
            return;
          }
          onOpenExternal(url);
        }}
        onStopWaiting={connectDialog.stopWaiting}
        onUseStashBase={() => {
          connectDialog.close();
          if (activeAgent !== DEFAULT_AGENT_ID) {
            const switched = runtime.tryStashBase(active);
            if (switched && creditOffer?.kind === 'sign-in') void onSignIn();
          } else if (creditOffer?.kind === 'sign-in') {
            void onSignIn();
          }
        }}
      />
    </>
  );
}
