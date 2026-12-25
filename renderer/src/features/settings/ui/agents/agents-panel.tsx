/** Native runtime setup belongs here; account access has its own page. */
import { Button } from '@/components/ui/button';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import type { AgentRuntime } from '@/features/settings/domain/agent-catalog';
import type { AgentRuntimeAction } from '@/features/settings/domain/agent-runtime-status';
import { useAccountView } from '@/features/settings/hooks/account-context';
import { useAgentRuntimes } from '@/features/settings/hooks/use-agent-runtimes';
import { useDefaultAccessMode } from '@/features/settings/hooks/use-default-access-mode';
import { AccountSignInActions } from '@/features/settings/ui/account/account-row';
import { PresetChoice } from '@/features/settings/ui/appearance/preset-choice';
import {
  SettingsGroup,
  SettingsList,
  SettingsMessage,
  SettingsPane,
  SettingsRow,
} from '@/features/settings/ui/rows';
import { isAgentAccessMode } from '@/shared/domain/agent-access';
import { EXTERNAL_AGENT_ORDER, isExternalAgentId } from '@/shared/domain/agent-plan';
import type { AgentSignInBrowserActions } from '@/shared/domain/agent-sign-in';
import { FailureNotice } from '@/shared/ui/failure-notice';
import { SignInPageLink } from '@/shared/ui/sign-in-page-link';

import { RuntimeRow } from './runtime-row';

const ACCESS_MODE_CHOICES = [
  { label: 'Auto', value: 'auto' },
  { label: 'Turbo', value: 'turbo' },
] as const;

export function AgentRuntimesPanel({
  agentRuntimeApi,
  onOpenAccount,
  signInBrowser,
}: {
  agentRuntimeApi: AgentRuntimePort;
  onOpenAccount(): void;
  signInBrowser?: AgentSignInBrowserActions | undefined;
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
  const openRuntimeSignIn = (runtime: AgentRuntime, url: string) => {
    const attemptId =
      runtime.preparation.kind === 'running' ? runtime.preparation.signInAttempt?.id : undefined;
    if (signInBrowser) {
      void signInBrowser.openManualSignIn(runtime.id, url, attemptId);
      return;
    }
    onOpenSignIn(url);
  };
  const copyRuntimeSignIn = (runtime: AgentRuntime, action: 'copy_link' | 'copy_command') => {
    const attemptId =
      runtime.preparation.kind === 'running' ? runtime.preparation.signInAttempt?.id : undefined;
    signInBrowser?.recordCopyAction(runtime.id, action, attemptId);
  };

  const { catalog } = runtimes;
  const stashbaseRuntime = catalog.runtimes.find((runtime) => runtime.id === 'stashbase') ?? null;
  const externalRuntimes = catalog.runtimes
    .filter((runtime) => runtime.id !== 'stashbase')
    .toSorted((left, right) => {
      const leftOrder = isExternalAgentId(left.id)
        ? EXTERNAL_AGENT_ORDER.indexOf(left.id)
        : Number.MAX_SAFE_INTEGER;
      const rightOrder = isExternalAgentId(right.id)
        ? EXTERNAL_AGENT_ORDER.indexOf(right.id)
        : Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder;
    });
  const stashbaseNeedsSignIn =
    stashbaseRuntime !== null &&
    ((stashbaseRuntime.preparation.kind === 'failed' &&
      stashbaseRuntime.preparation.failure.refusal === 'account-required') ||
      account.account?.signedIn === false);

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
          {stashbaseRuntime && (
            <RuntimeRow
              busy={runtimes.busy(stashbaseRuntime.id)}
              descriptionOverride={
                stashbaseNeedsSignIn && account.signInPending
                  ? 'Complete sign-in in your browser.'
                  : undefined
              }
              extra={
                stashbaseNeedsSignIn ? (
                  <>
                    {account.signInUrl && (
                      <SignInPageLink
                        className="mt-1"
                        url={account.signInUrl}
                        onCopy={() => signInBrowser?.recordCopyAction('stashbase', 'copy_link')}
                        onOpen={(url) =>
                          signInBrowser
                            ? void signInBrowser.openManualSignIn('stashbase', url)
                            : onOpenSignIn(url)
                        }
                      />
                    )}
                    {account.failure && (
                      <FailureNotice className="mt-1" failure={account.failure} />
                    )}
                  </>
                ) : null
              }
              failure={runtimes.failure(stashbaseRuntime.id)}
              key={stashbaseRuntime.id}
              onAction={onAction}
              onOpenSignIn={onOpenSignIn}
              onStop={onStop}
              runtime={stashbaseRuntime}
              trailOverride={
                stashbaseNeedsSignIn ? (
                  <AccountSignInActions account={account} />
                ) : (
                  <Button size="compact" variant="tertiary" onClick={onOpenAccount}>
                    Manage account
                  </Button>
                )
              }
            />
          )}
          {externalRuntimes.map((runtime) => (
            <RuntimeRow
              busy={runtimes.busy(runtime.id)}
              failure={runtimes.failure(runtime.id)}
              key={runtime.id}
              onAction={onAction}
              onCopySignInCommand={() => copyRuntimeSignIn(runtime, 'copy_command')}
              onCopySignInLink={() => copyRuntimeSignIn(runtime, 'copy_link')}
              onOpenSignIn={(url) => openRuntimeSignIn(runtime, url)}
              onStop={onStop}
              runtime={runtime}
            />
          ))}
        </SettingsList>
      </SettingsGroup>
    </SettingsPane>
  );
}
