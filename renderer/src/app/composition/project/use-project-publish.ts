/** Composes the active project's Publish state for ProjectSidebar and WorkspaceDialogs. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import type { SettingsCommand } from '@/app/composition/commands/use-workspace-commands';
import { useDependencies } from '@/app/composition/dependency-context';
import type { DocumentTabsRuntime } from '@/features/documents/public';
import { publishText as t, type PublishDialogProps } from '@/features/publish/public';
import { useAccountView } from '@/features/settings/public';
import type { ActiveProjectFolder, ProjectPublishAction } from '@/features/workspace/public';

export interface ProjectPublishState {
  accountGeneration?: string | null | undefined;
  action?: ProjectPublishAction | undefined;
  available: boolean;
  signedIn: boolean;
  dialogProps?: PublishDialogProps | undefined;
}

export function useProjectPublish(
  activeFolder: ActiveProjectFolder | null,
  documents: DocumentTabsRuntime | null,
  settings: SettingsCommand,
): ProjectPublishState {
  const dependencies = useDependencies();
  const queryClient = useQueryClient();
  const { account } = useAccountView();
  const [dialog, setDialog] = useState<{ root: string; generation: string | null } | null>(null);

  const api = dependencies.publish;
  const root = activeFolder?.path;
  const generation = account ? (account.generation ?? null) : null;

  if (dialog && (dialog.root !== root || dialog.generation !== generation)) setDialog(null);

  const status = useQuery<PublishDialogProps['status']>({
    queryKey: ['publish', 'status', root, generation],
    queryFn: ({ signal }) =>
      root && api ? api.status(root, signal, true) : Promise.resolve({ available: false }),
    enabled: Boolean(root && api),
    retry: false,
  });

  const handleRefresh = useCallback(
    (checkChanges = true) => {
      if (!root || !api) return;
      void queryClient.fetchQuery({
        queryKey: ['publish', 'status', root, generation],
        queryFn: ({ signal }) => api.status(root, signal, checkChanges),
      });
      void queryClient.invalidateQueries({ queryKey: ['publish', 'publications'] });
    },
    [api, generation, queryClient, root],
  );

  if (
    !root ||
    !api ||
    !status.data?.available ||
    (documents && documents.scope.folderPath !== root) ||
    (status.data.accountGeneration !== undefined && status.data.accountGeneration !== generation)
  ) {
    return {
      accountGeneration: account ? (account.generation ?? null) : undefined,
      available: false,
      signedIn: Boolean(account?.signedIn),
    };
  }

  const signedIn = Boolean(account?.signedIn || status.data.account);

  const setOpen = (open: boolean) => setDialog(open ? { root, generation } : null);
  const target = status.data.target ?? null;
  const activeJob = status.data.activeJob ?? null;
  const state: ProjectPublishAction['state'] = activeJob
    ? 'publishing'
    : target?.hasUnpublishedChanges
      ? 'changes'
      : target
        ? 'published'
        : 'idle';

  const label = activeJob
    ? t('Publishing…')
    : target?.hasUnpublishedChanges
      ? t('Publish update')
      : target
        ? t('Published')
        : t('Publish');

  const description = target?.hasUnpublishedChanges ? t('Unpublished changes') : undefined;

  const tooltip = activeJob
    ? t('Publishing…')
    : target
      ? target.hasUnpublishedChanges
        ? `${t('Published')} · ${t('Unpublished changes')}`
        : t('Published')
      : t('Publish');

  return {
    accountGeneration: generation,
    available: true,
    signedIn,
    action: {
      label,
      description,
      tooltip,
      state,
      open: (surface = 'titlebar') => {
        dependencies.recordUsage({
          event: 'project_publish_action',
          surface,
          action: 'dialog_opened',
        });
        setOpen(true);
      },
    },
    dialogProps: {
      open: dialog !== null,
      onOpenChange: setOpen,
      api,
      hasDirtyDrafts: () => Boolean(documents?.hasUnsavedEdits?.()),
      onCopyLink: () =>
        dependencies.recordUsage({
          event: 'project_publish_action',
          surface: 'dialog',
          action: 'copy_link',
        }),
      onFlushDrafts: () => documents?.flush() ?? Promise.resolve(true),
      onOpenAccount: () => {
        dependencies.recordUsage({
          event: 'project_publish_action',
          surface: 'dialog',
          action: 'sign_in_clicked',
        });
        settings.openSettings('account');
      },
      onOpenExternal: (href) => {
        dependencies.recordUsage({
          event: 'project_publish_action',
          surface: 'dialog',
          action: 'open_browser',
        });
        void dependencies.documents.openExternal(href);
      },
      onOpenManage: () => {
        dependencies.recordUsage({
          event: 'project_publish_action',
          surface: 'dialog',
          action: 'open_manage',
        });
        settings.openSettings('publish');
      },
      onRefresh: handleRefresh,
      root,
      signedIn,
      status: status.data,
    },
  };
}
