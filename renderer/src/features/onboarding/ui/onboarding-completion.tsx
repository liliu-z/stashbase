import { CheckCircle2, FolderOpen } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { CreatedOnboardingWorkspace } from '@/features/onboarding/domain/types';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureNotice } from '@/shared/ui/failure-notice';

export interface OnboardingCompletionProps {
  workspace: CreatedOnboardingWorkspace;
  opening: boolean;
  failure: FailureView | null;
  onOpenWorkspace(): void;
}

export function OnboardingCompletion({
  workspace,
  opening,
  failure,
  onOpenWorkspace,
}: OnboardingCompletionProps) {
  const shape = useShape();
  const count = workspace.copiedTemplates.length;

  return (
    <div className="flex flex-col items-center py-4 text-center">
      <span
        className={cn(
          'flex size-12 items-center justify-center border border-border bg-surface-3 text-foreground shadow-surface-2',
          shape.circle,
        )}
      >
        <CheckCircle2 aria-hidden="true" className="size-6" strokeWidth={1.75} />
      </span>

      <h2 className="mt-5 text-display font-semibold tracking-tight text-foreground">
        You&apos;re all set!
      </h2>
      <p className="mt-2.5 max-w-lg text-body leading-relaxed text-muted-foreground">
        {count > 0
          ? 'Your unified workspace is ready. Your selected templates are combined into one project with one shared profile, while each module keeps its own context.'
          : 'Your workspace is ready from the standard StashBase starter and you can start working with your AI agents.'}
      </p>

      <div
        className={cn(
          'mt-6 w-full max-w-md border border-border bg-surface-2 p-4 text-left',
          shape.panel,
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption font-medium text-muted-foreground">Workspace</span>
          <span className="truncate text-body font-semibold text-foreground">
            {workspace.workspaceName}
          </span>
        </div>

        <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2">
          <span className="text-caption font-medium text-muted-foreground">Modules installed</span>
          <Badge color={count > 0 ? 'green' : 'gray'} size="compact">
            {count}
          </Badge>
        </div>

        {count > 0 && (
          <ul className="mt-3 flex flex-col gap-1.5 border-t border-border pt-3">
            {workspace.copiedTemplates.map((template) => (
              <li
                key={template.id}
                className="flex items-center justify-between gap-2 text-caption text-foreground"
              >
                <span className="truncate font-medium">{template.name}</span>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {`${template.relativePath}/`}
                </span>
              </li>
            ))}
          </ul>
        )}

        {workspace.rootFiles.length > 0 && (
          <div className="mt-3 border-t border-border pt-3">
            <p className="text-caption font-medium text-muted-foreground">Root files created</p>
            <ul className="mt-1.5 flex flex-wrap gap-1.5">
              {workspace.rootFiles.map((file) => (
                <li
                  key={file}
                  className="rounded border border-border bg-surface-1 px-1.5 py-0.5 font-mono text-caption text-foreground"
                >
                  {file}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {failure && <FailureNotice className="mt-4" failure={failure} />}

      <div className="mt-7 flex justify-center">
        <Button
          leadingIcon={FolderOpen}
          loading={opening}
          onClick={onOpenWorkspace}
          variant="primary"
        >
          Open Workspace
        </Button>
      </div>
    </div>
  );
}
