/**
 * First-run and Settings-relaunchable onboarding dialog floating above the
 * Welcome screen. Step 1 asks whether to open an existing folder or create a
 * new project; creating a new project walks through a lightweight 2-step flow.
 */
import { motion } from 'framer-motion';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import type {
  OnboardingFolderPickerPort,
  OnboardingProjectCreatorPort,
} from '@/features/onboarding/application/ports';
import type {
  OnboardingFocusOption,
  OnboardingStepEvent,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import { useOnboardingDialog } from '@/features/onboarding/hooks/use-onboarding-dialog';
import { spring } from '@/lib/springs';
import { useMotionTier } from '@/lib/use-motion-tier';

import { FocusStep } from './focus-step';
import { ProjectSetupStep } from './project-setup-step';
import { StartStep } from './start-step';

export interface OnboardingDialogProps {
  readonly open: boolean;
  readonly availableTemplates: readonly OnboardingTemplate[];
  readonly focusOptions: readonly OnboardingFocusOption[];
  readonly creator: OnboardingProjectCreatorPort;
  readonly folderPicker: OnboardingFolderPickerPort;
  readonly openingExisting: boolean;
  readonly openFailure: string | null;
  onOpenExistingFolder(): void;
  onEnterFolder(folderPath: string, signal: AbortSignal): Promise<void>;
  readonly onProjectCreated?:
    | ((folderPath: string, moduleIds: readonly string[]) => void)
    | undefined;
  readonly onStepEvent?: ((event: OnboardingStepEvent) => void) | undefined;
  onComplete(): void;
  onDismiss(): void;
}

export function OnboardingDialog({
  open,
  availableTemplates,
  focusOptions,
  creator,
  folderPicker,
  openingExisting,
  openFailure,
  onOpenExistingFolder,
  onEnterFolder,
  onProjectCreated,
  onStepEvent,
  onComplete,
  onDismiss,
}: OnboardingDialogProps) {
  const arrive = useMotionTier(spring.moderate);

  const flow = useOnboardingDialog({
    open,
    availableTemplates,
    focusOptions,
    creator,
    folderPicker,
    onOpenExistingFolder,
    onComplete,
    onDismiss,
    onEnterFolder,
    onProjectCreated,
    onStepEvent,
  });

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next && open && !flow.creating && !openingExisting) {
          flow.dismiss('dismissed');
        }
      }}
      open={open}
    >
      <DialogContent
        className="max-h-[min(88vh,44rem)] max-w-[460px] overflow-y-auto"
        closeDisabled={flow.creating || openingExisting}
        initialFocus={flow.step === 'start' ? 'panel' : 'first'}
        width="wide"
      >
        <motion.div
          key={flow.step}
          animate={{ opacity: 1, y: 0 }}
          initial={{ opacity: 0, y: 4 }}
          transition={arrive}
        >
          {flow.step === 'start' && (
            <StartStep
              onCreateNew={flow.startCreateNew}
              onOpenExisting={flow.openExistingFolder}
              onSkip={() => flow.dismiss('skipped')}
              openFailure={openFailure}
              openingExisting={openingExisting}
            />
          )}

          {flow.step === 'focus' && (
            <FocusStep
              focusOptions={focusOptions}
              note={flow.note}
              onBack={() => flow.goBack('focus', 'start')}
              onContinue={flow.continueFromFocus}
              onNoteChange={flow.updateNote}
              onSkip={flow.skipFocus}
              onToggle={flow.toggleFocus}
              selected={flow.focusAreas}
            />
          )}

          {flow.step === 'setup' && (
            <ProjectSetupStep
              canCreate={flow.canCreate}
              creating={flow.creating}
              existingPath={flow.existingPath}
              failure={flow.failure}
              inputLocked={flow.inputLocked}
              location={flow.location}
              locationLoaded={flow.locationLoaded}
              nameIssue={flow.nameIssue}
              onBack={() => flow.goBack('setup', 'focus')}
              onChooseLocation={() => void flow.chooseLocation()}
              onCreate={flow.createAndOpen}
              onOpenExistingDestination={flow.openExistingDestination}
              onProjectNameChange={flow.updateProjectName}
              onStartAnotherProject={flow.startAnotherProject}
              onToggleTemplate={flow.toggleTemplate}
              orderedTemplates={flow.orderedTemplates}
              projectName={flow.projectName}
              recommendedById={flow.recommendedById}
              retainedPath={flow.retainedPath}
              selectedTemplateIds={flow.selectedTemplateIds}
            />
          )}
        </motion.div>
      </DialogContent>
    </Dialog>
  );
}
