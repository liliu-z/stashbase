import { Button } from '@/components/ui/button';
import type { LocalComponentPort } from '@/features/settings/application/ports';
import {
  useLocalComponent,
  type LocalComponentViewModel,
} from '@/features/settings/hooks/use-local-component';
import { SettingsGroup, SettingsList, SettingsRow } from '@/features/settings/ui/rows';
import { FailureNotice } from '@/shared/ui/failure-notice';

function LocalComponentGroup({ model }: { model: LocalComponentViewModel }) {
  return (
    <SettingsGroup title="Text extraction">
      <SettingsList>
        <SettingsRow
          title="PDF and image text extraction"
          detail={<span role="status">{model.description}</span>}
          trail={
            model.canRetry ? (
              <Button disabled={model.busy} onClick={model.retry} size="compact" variant="tertiary">
                Retry
              </Button>
            ) : undefined
          }
        />
      </SettingsList>
      {model.failure && (
        <>
          <FailureNotice failure={model.failure} />
          <Button onClick={model.reload} size="compact" variant="tertiary">
            Refresh status
          </Button>
        </>
      )}
    </SettingsGroup>
  );
}

/** Shown only beside a source waiting for the shared PDF/OCR component. */
export function LocalComponentRecovery({ port }: { port?: LocalComponentPort | undefined }) {
  const model = useLocalComponent(port, true);
  if (!model || (model.status !== 'failed' && model.status !== 'downloading' && !model.failure))
    return null;
  return (
    <div className="shrink-0 border-b border-border p-3">
      <LocalComponentGroup model={model} />
    </div>
  );
}
