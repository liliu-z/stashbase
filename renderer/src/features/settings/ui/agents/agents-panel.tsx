/** Native runtime setup belongs here; account access has its own page. */
import { Button } from '@/components/ui/button';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import type { AgentRuntime } from '@/features/settings/domain/agent-catalog';
import type { AgentRuntimeAction } from '@/features/settings/domain/agent-runtime-status';
import { useAccountView } from '@/features/settings/hooks/account-context';
import { useAgentRuntimes } from '@/features/settings/hooks/use-agent-runtimes';
import { useDefaultAccessMode } from '@/features/settings/hooks/use-default-access-mode';
import { PresetChoice } from '@/features/settings/ui/appearance/preset-choice';
import {
  SettingsGroup,
  SettingsList,
  SettingsMessage,
  SettingsPane,
  SettingsRow,
} from '@/features/settings/ui/rows';
import { isAgentAccessMode } from '@/shared/domain/agent-access';
import { FailureNotice } from '@/shared/ui/failure-notice';

import { RuntimeRow } from './runtime-row';

const ACCESS_MODE_CHOICES = [
  { label: 'Auto', value: 'auto' },
  { label: 'Turbo', value: 'turbo' },
] as const;

export function AgentRuntimesPanel({
  agentRuntimeApi,
  onOpenAccount,
}: {
  agentRuntimeApi: AgentRuntimePort;
  onOpenAccount(): void;
}) {
  const account = useAccountView();
  const runtimes = useAgentRuntimes(agentRuntimeApi);
  const defaultAccessMode = useDefaultAccessMode(agentRuntimeApi);

  const onAction = (action: AgentRuntimeAction, runtime: AgentRuntime) => {
    if (action.kind === 'login') runtimes.login(runtime.id);
    else if (action.kind === 'reset-provider') runtimes.resetProvider(runtime.id);
    else if (action.kind === 'update') runtimes.update(runtime.id);
    else runtimes.install(runtime.id);
  };
  const onStop = (runtime: AgentRuntime) => {
    if (runtime.preparation.kind === 'running') {
      runtimes.stop(runtime.id, runtime.preparation.signInAttempt?.id);
    }
  };
  const onOpenSignIn = (url: string) => void account.openExternal(url);

  const { catalog } = runtimes;

  return (
    <SettingsPane title="Agents">
      {defaultAccessMode.available && (
        <SettingsGroup
          hint={
            defaultAccessMode.failure ? (
              <FailureNotice failure={defaultAccessMode.failure} />
            ) : undefined
          }
          title="Permissions"
        >
          <SettingsList>
            <SettingsRow
              detail="Starting mode for new projects. Auto allows project work and remembers approved actions per chat; Turbo runs without asking for approval."
              title="Default permission mode"
              trail={
                <PresetChoice
                  choices={ACCESS_MODE_CHOICES}
                  disabled={defaultAccessMode.loading || defaultAccessMode.saving}
                  label="Default permission mode"
                  onChoose={(value) => {
                    if (isAgentAccessMode(value)) defaultAccessMode.change(value);
                  }}
                  value={defaultAccessMode.mode}
                />
              }
            />
          </SettingsList>
        </SettingsGroup>
      )}
      <SettingsGroup title="StashBase Agent">
        <SettingsList as="ul">
          {catalog.runtimes
            .filter((runtime) => runtime.id === 'stashbase')
            .map((runtime) => (
              // Account access is managed on its own page.
              <RuntimeRow
                key={runtime.id}
                runtime={runtime}
                busy={runtimes.busy(runtime.id)}
                failure={runtimes.failure(runtime.id)}
                onAction={onAction}
                onOpenSignIn={onOpenSignIn}
                onStop={onStop}
              />
            ))}
          <SettingsRow
            as="li"
            title="StashBase account"
            detail="Manage sign-in methods, credits and subscription."
            trail={
              <Button size="compact" variant="tertiary" onClick={onOpenAccount}>
                Open account
              </Button>
            }
          />
        </SettingsList>
      </SettingsGroup>

      <SettingsGroup title="Your agents">
        <SettingsList as="ul">
          {catalog.loading && <SettingsMessage as="li" message="Checking agents…" />}
          {catalog.failed && (
            <SettingsMessage
              as="li"
              message={catalog.failure?.message ?? 'Could not load agents.'}
              onRetry={runtimes.refreshCatalog}
            />
          )}
          {catalog.runtimes
            .filter((runtime) => runtime.id !== 'stashbase')
            .map((runtime) => (
              <RuntimeRow
                busy={runtimes.busy(runtime.id)}
                failure={runtimes.failure(runtime.id)}
                key={runtime.id}
                onAction={onAction}
                onOpenSignIn={onOpenSignIn}
                onStop={onStop}
                runtime={runtime}
              />
            ))}
        </SettingsList>
      </SettingsGroup>
    </SettingsPane>
  );
}
