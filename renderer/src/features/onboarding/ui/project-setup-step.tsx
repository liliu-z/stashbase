/**
 * Step 3 (New project 2 of 2): Pick optional templates (recommended first) and
 * choose the new project's name and local folder location, then create & open.
 */
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type {
  OnboardingRecommendation,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import { FOCUS_RING } from '@/lib/focus-ring';
import { useIcon } from '@/lib/icon-context';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureNotice } from '@/shared/ui/failure-notice';

export interface ProjectSetupStepProps {
  readonly projectName: string;
  readonly nameIssue: string | null;
  readonly location: string | null;
  readonly locationLoaded: boolean;
  readonly orderedTemplates: readonly OnboardingTemplate[];
  readonly recommendedById: ReadonlyMap<string, OnboardingRecommendation>;
  readonly selectedTemplateIds: readonly string[];
  readonly creating: boolean;
  readonly inputLocked: boolean;
  readonly canCreate: boolean;
  readonly failure: FailureView | null;
  readonly existingPath: string | null;
  readonly retainedPath: string | null;
  onProjectNameChange(value: string): void;
  onChooseLocation(): void;
  onToggleTemplate(id: string): void;
  onBack(): void;
  onStartAnotherProject(): void;
  onOpenExistingDestination(): void;
  onCreate(): void;
}

export function ProjectSetupStep({
  projectName,
  nameIssue,
  location,
  locationLoaded,
  orderedTemplates,
  recommendedById,
  selectedTemplateIds,
  creating,
  inputLocked,
  canCreate,
  failure,
  existingPath,
  retainedPath,
  onProjectNameChange,
  onChooseLocation,
  onToggleTemplate,
  onBack,
  onStartAnotherProject,
  onOpenExistingDestination,
  onCreate,
}: ProjectSetupStepProps) {
  const CheckIcon = useIcon('check');
  const shape = useShape();
  const selectedCount = selectedTemplateIds.length;

  return (
    <form
      className="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (canCreate) onCreate();
      }}
    >
      <div className="pr-8">
        <p className="text-caption font-medium text-muted-foreground">Step 2 of 2</p>
        <DialogTitle className="mt-1">Set up your project</DialogTitle>
        <DialogDescription className="mt-1">
          Choose a name, location, and optional templates.
        </DialogDescription>
      </div>

      <div className="mt-4 flex flex-col gap-4">
        <InputGroup className="w-full">
          <InputField
            autoComplete="off"
            disabled={inputLocked}
            error={nameIssue ?? undefined}
            label="Project name"
            onChange={onProjectNameChange}
            placeholder="My project"
            resting="outline"
            spellCheck={false}
            value={projectName}
          />
          <InputField
            action={
              <Button
                disabled={inputLocked}
                onClick={onChooseLocation}
                size="compact"
                type="button"
                variant="tertiary"
              >
                Change…
              </Button>
            }
            disabled={inputLocked}
            label="Location"
            onChange={() => {}}
            placeholder={locationLoaded ? 'Choose a location' : 'Loading location…'}
            readOnly
            resting="outline"
            spellCheck={false}
            title={location ?? undefined}
            value={location ?? ''}
          />
        </InputGroup>

        {orderedTemplates.length > 0 && (
          <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
            <div className="flex items-baseline justify-between gap-2 px-2.5">
              <legend className="p-0 text-body text-muted-foreground">Templates</legend>
              <span
                className={cn(
                  'text-caption tabular-nums',
                  selectedCount > 0 ? 'font-medium text-foreground' : 'text-muted-foreground',
                )}
              >
                {selectedCount === 0
                  ? 'Optional'
                  : selectedCount === 1
                    ? '1 selected'
                    : `${selectedCount} selected`}
              </span>
            </div>

            <div
              className={cn(
                'flex max-h-72 flex-col divide-y divide-border overflow-y-auto border border-border',
                shape.panel,
              )}
            >
              {orderedTemplates.map((template) => {
                const checked = selectedTemplateIds.includes(template.id);
                const recommended = recommendedById.has(template.id);
                const inputId = `onboarding-template-${template.id}`;
                return (
                  <label
                    key={template.id}
                    aria-label={template.name}
                    className={cn(
                      'group relative flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors duration-fast',
                      'hover:bg-hover/60 has-[:focus-visible]:bg-hover',
                      inputLocked && 'pointer-events-none opacity-60',
                    )}
                    htmlFor={inputId}
                  >
                    <span className="relative mt-[2px] flex size-4 shrink-0 items-center justify-center">
                      <input
                        checked={checked}
                        className={cn(
                          'peer absolute inset-0 m-0 size-full cursor-pointer appearance-none border transition-colors duration-fast outline-none',
                          shape.mark,
                          checked
                            ? 'border-foreground bg-foreground'
                            : 'border-foreground/30 bg-transparent group-hover:border-foreground/50',
                          FOCUS_RING,
                        )}
                        disabled={inputLocked}
                        id={inputId}
                        onChange={() => onToggleTemplate(template.id)}
                        type="checkbox"
                      />
                      <CheckIcon
                        aria-hidden="true"
                        className={cn(
                          'pointer-events-none relative text-background transition-opacity duration-fast',
                          checked ? 'opacity-100' : 'opacity-0',
                        )}
                        size={11}
                        strokeWidth={2.5}
                      />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-body font-medium text-foreground">
                          {template.name}
                        </span>
                        <span
                          className={cn(
                            'shrink-0 text-caption',
                            recommended
                              ? 'font-medium text-foreground/70'
                              : 'text-muted-foreground capitalize',
                          )}
                        >
                          {recommended ? 'Recommended' : template.category}
                        </span>
                      </span>
                      <span className="text-caption leading-snug text-muted-foreground">
                        {template.description}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        )}

        {retainedPath && (
          <p className="m-0 pl-2.5 text-caption text-muted-foreground">
            Local project: {retainedPath}
          </p>
        )}

        {failure && <FailureNotice className="m-0 pl-2.5" failure={failure} />}
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
        <Button disabled={creating} onClick={onBack} type="button" variant="ghost">
          Back
        </Button>
        <div className="flex flex-wrap items-center gap-2">
          {retainedPath && (
            <Button
              disabled={creating}
              onClick={onStartAnotherProject}
              type="button"
              variant="tertiary"
            >
              Change name
            </Button>
          )}
          {existingPath && (
            <Button
              disabled={creating}
              onClick={onOpenExistingDestination}
              type="button"
              variant="tertiary"
            >
              Open existing folder
            </Button>
          )}
          <Button disabled={!canCreate} loading={creating} type="submit">
            {retainedPath ? 'Open project' : 'Create & open'}
          </Button>
        </div>
      </div>
    </form>
  );
}
