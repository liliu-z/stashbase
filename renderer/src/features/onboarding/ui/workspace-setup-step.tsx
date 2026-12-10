/**
 * Step 4 of 4: Workspace naming, location selection, selected template summary,
 * and workspace creation trigger.
 */
import { FolderOpen } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type { OnboardingTemplate } from '@/features/onboarding/domain/types';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureNotice } from '@/shared/ui/failure-notice';

export interface WorkspaceSetupStepProps {
  workspaceName: string;
  workspaceNameIssue: string | null;
  location: string | null;
  locationLoaded: boolean;
  selectedTemplates: readonly OnboardingTemplate[];
  creating: boolean;
  failure: FailureView | null;
  onWorkspaceNameChange(value: string): void;
  onChooseLocation(): void;
  onBack(): void;
  onCreate(): void;
  onSkip(): void;
}

export function WorkspaceSetupStep({
  workspaceName,
  workspaceNameIssue,
  location,
  locationLoaded,
  selectedTemplates,
  creating,
  failure,
  onWorkspaceNameChange,
  onChooseLocation,
  onBack,
  onCreate,
  onSkip,
}: WorkspaceSetupStepProps) {
  const shape = useShape();
  const canCreate = !creating && !workspaceNameIssue && Boolean(location);

  return (
    <div className="flex flex-col">
      <div>
        <h2 className="text-title font-semibold tracking-tight text-foreground">
          Your workspace is almost ready!
        </h2>
        <p className="mt-1.5 text-body text-muted-foreground">
          A workspace for your selected workflows and templates.
        </p>
      </div>

      <div className="mt-6">
        <InputGroup className="w-full" size="default">
          <InputField
            autoComplete="off"
            disabled={creating}
            error={workspaceNameIssue ?? undefined}
            label="Workspace name"
            onChange={onWorkspaceNameChange}
            placeholder="My Workspace"
            resting="filled"
            spellCheck={false}
            value={workspaceName}
          />
          <div className="flex items-end gap-2">
            <InputField
              className="min-w-0 flex-1"
              disabled={creating}
              label="Location"
              onChange={() => {}}
              placeholder={locationLoaded ? 'Choose a location' : 'Loading location…'}
              readOnly
              resting="filled"
              spellCheck={false}
              title={location ?? undefined}
              value={location ?? ''}
            />
            <Button
              className="shrink-0"
              disabled={creating}
              leadingIcon={FolderOpen}
              onClick={onChooseLocation}
              variant="tertiary"
            >
              Change…
            </Button>
          </div>
        </InputGroup>
      </div>

      <div
        className={cn(
          'mt-6 border border-border bg-surface-2 p-4',
          shape.panel,
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">
            Selected templates
          </h3>
          <Badge color="gray" size="compact">
            {selectedTemplates.length === 0
              ? 'None'
              : `${selectedTemplates.length} selected`}
          </Badge>
        </div>

        {selectedTemplates.length > 0 ? (
          <ul className="mt-3 flex flex-col divide-y divide-border">
            {selectedTemplates.map((template) => (
              <li
                key={template.id}
                className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <p className="truncate text-body font-medium text-foreground">{template.name}</p>
                  <p className="truncate text-caption text-muted-foreground">
                    {template.description}
                  </p>
                </div>
                <Badge className="shrink-0 capitalize" color="gray" size="compact">
                  {template.category}
                </Badge>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-caption text-muted-foreground">
            Your workspace will start as an empty local project folder. You can add templates from
            the Gallery anytime.
          </p>
        )}
      </div>

      {failure && <FailureNotice className="mt-4" failure={failure} />}

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
        <Button disabled={creating} onClick={onBack} variant="ghost">
          Back
        </Button>
        <div className="flex items-center gap-2">
          <Button disabled={creating} onClick={onSkip} variant="ghost">
            Skip
          </Button>
          <Button
            disabled={!canCreate}
            loading={creating}
            onClick={onCreate}
            variant="primary"
          >
            Create My Workspace
          </Button>
        </div>
      </div>
    </div>
  );
}
