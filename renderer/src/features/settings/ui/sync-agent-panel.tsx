/** Explicit project-level Cloud Agent access and one-file reference selection. */
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type { SyncSettingsPort } from '@/features/settings/application/sync-ports';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import { syncText as t } from './sync-copy';

export function SyncAgentPanel({
  api,
  root,
  scope,
  busy,
  paused,
  perform,
  onAgentReference,
}: {
  api: SyncSettingsPort;
  root: string;
  scope: string;
  busy: boolean;
  paused: boolean;
  perform: (work: () => Promise<void>) => Promise<void>;
  onAgentReference: (root: string, reference: string, path: string) => boolean;
}) {
  const [agentAccess, setAgentAccess] = useState<{ available: boolean; enabled: boolean } | null>(
    null,
  );
  const [agentPath, setAgentPath] = useState('');
  const { agentAccess: load, setAgentAccess: change, agentReference: reference } = api;
  if (!load || !change || !reference) return null;
  return (
    <SettingsGroup title={t('Cloud Agent access')}>
      <SettingsList>
        <SettingsRow
          title={t('Read synced text files')}
          detail={t(
            'Allow StashBase Agent to read explicitly selected synced text files in this project. Revoke permission at any time.',
          )}
          trail={
            <Button
              disabled={busy}
              variant="secondary"
              onClick={() =>
                void perform(async () =>
                  setAgentAccess(await load(root, scope, AbortSignal.timeout(30_000))),
                )
              }
            >
              {t('Check permission')}
            </Button>
          }
        />
        {agentAccess && (
          <SettingsRow
            title={t(agentAccess.enabled ? 'Allowed' : 'Revoked')}
            trail={
              <Button
                disabled={busy || (!agentAccess.available && !agentAccess.enabled)}
                variant="secondary"
                onClick={() =>
                  void perform(async () =>
                    setAgentAccess(
                      await change(root, scope, !agentAccess.enabled, AbortSignal.timeout(30_000)),
                    ),
                  )
                }
              >
                {t(agentAccess.enabled ? 'Revoke access' : 'Allow access')}
              </Button>
            }
          />
        )}
        {agentAccess?.available && agentAccess.enabled && (
          <SettingsRow
            title={t('Select a synced text file')}
            detail={t(
              'A scoped file reference will be added to the current StashBase Agent draft. Review the message before sending.',
            )}
          >
            <input
              aria-label={t('Project-relative file path')}
              className="w-full border border-border bg-background p-2 text-body"
              value={agentPath}
              onChange={(event) => setAgentPath(event.target.value)}
            />
            <Button
              disabled={busy || !agentPath.trim() || paused}
              onClick={() =>
                void perform(async () => {
                  const result = await reference(
                    root,
                    scope,
                    agentPath.trim(),
                    AbortSignal.timeout(30_000),
                  );
                  if (!onAgentReference(root, result, agentPath.trim()))
                    throw new Error('select-agent');
                })
              }
            >
              {t('Add to Agent draft')}
            </Button>
          </SettingsRow>
        )}
      </SettingsList>
    </SettingsGroup>
  );
}
