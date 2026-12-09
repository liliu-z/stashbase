import type { AppDependencies } from '@/app/dependencies';
import type { useProjectEntry } from '@/features/workspace/public';

type ScopeDialogDecision = Parameters<NonNullable<Parameters<typeof useProjectEntry>[4]>>[0];

const WARNING_KIND_BY_REASON = {
  'broad-root': 'broad_root',
  'large-folder': 'large_folder',
  'slow-folder': 'slow_folder',
} as const;

export function folderScopeUsage(
  recordUsage: AppDependencies['recordUsage'],
  openFolder: () => void,
) {
  return {
    recordDialogDecision({ outcome, warningKind }: ScopeDialogDecision) {
      recordUsage({
        event: 'project_folder_scope',
        stage: 'dialog',
        outcome,
        warning_kind: WARNING_KIND_BY_REASON[warningKind],
      });
    },
    chooseAnotherFolder() {
      recordUsage({ event: 'project_folder_scope', stage: 'loading', outcome: 'switch_folder' });
      openFolder();
    },
    recordSlowLoadingNotice() {
      recordUsage({
        event: 'project_folder_scope',
        stage: 'loading',
        outcome: 'slow_notice_shown',
      });
    },
  };
}
