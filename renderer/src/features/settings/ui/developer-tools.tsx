import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import { useAccountView } from '@/features/settings/hooks/account-context';
import { useAgentRuntimes } from '@/features/settings/hooks/use-agent-runtimes';

import { DebugBlock } from './agents/debug-block';

export interface DeveloperToolsProps {
  agentRuntimeApi: AgentRuntimePort;
  onClose(): void;
  open: boolean;
  updatePreview?: ReactNode;
}

export default function DeveloperToolsDialog({
  agentRuntimeApi,
  onClose,
  open,
  updatePreview,
}: DeveloperToolsProps) {
  const runtimes = useAgentRuntimes(agentRuntimeApi);
  const account = useAccountView();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent>
        <DialogTitle>Developer tools</DialogTitle>
        <DebugBlock runtimes={runtimes} />
        {/* The sign-in modal appears on a signed-out cold launch once a project
         *  is open; this brings it back so that entry can be checked again
         *  without restarting. */}
        <div className="flex items-center justify-between gap-3">
          <p className="text-caption text-muted-foreground">Cold-launch sign-in modal</p>
          <Button
            onClick={() => {
              onClose();
              account.resetSignInPrompt();
            }}
            size="compact"
            variant="tertiary"
          >
            Show again
          </Button>
        </div>
        {updatePreview}
      </DialogContent>
    </Dialog>
  );
}
