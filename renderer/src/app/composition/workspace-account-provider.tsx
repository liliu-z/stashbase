/** The workspace window's shared account projection for project chrome and Settings. */
import type { ReactNode } from 'react';

import { AccountProvider } from '@/features/settings/public';
import { useProject } from '@/features/workspace/public';

import { useDependencies } from './dependency-context';

export function WorkspaceAccountProvider({ children }: { children: ReactNode }) {
  const dependencies = useDependencies();
  const project = useProject(dependencies.workspace.adapters.project).data;
  return (
    // One account for the window: the sidebar's footer row, the composer's
    // runtime picker, and Settings all read the same open sign-in rather than
    // each starting one of their own.
    <AccountProvider
      launchPromptEnabled={project === undefined ? null : project.activeFolder !== null}
      onSignInPrompt={(signInEntry, outcome) =>
        dependencies.recordUsage({
          event: 'account_sign_in_prompt',
          entry: signInEntry,
          outcome,
        })
      }
      openExternal={dependencies.documents.openExternal}
      port={dependencies.settings.accountApi}
    >
      {children}
    </AccountProvider>
  );
}
