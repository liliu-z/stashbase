/** Desktop notification policy selector and permission recovery in General settings. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  type SelectOption,
} from '@/components/ui/select';
import {
  SettingsGroup,
  SettingsList,
  SettingsMessage,
  SettingsRow,
} from '@/features/settings/ui/rows';
import type {
  NotificationKind,
  NotificationPreferencesPort,
  NotificationStatus,
} from '@/shared/domain/notifications';

type NotificationPreset = 'off' | 'needed' | 'all';

const PRESET_OPTIONS: readonly SelectOption[] = [
  { value: 'off', label: 'Off' },
  { value: 'needed', label: 'Only when needed' },
  { value: 'all', label: 'All' },
];

const PRESET_DETAIL: Record<NotificationPreset, string> = {
  off: 'Desktop notifications are turned off.',
  needed:
    'Notify while StashBase is in the background when an agent needs approval, an answer, or could not finish.',
  all: 'Notify while StashBase is in the background for approvals, answers, failures, and finished chats.',
};

const PRESET_CATEGORIES: Record<
  Exclude<NotificationPreset, 'off'>,
  Record<NotificationKind, boolean>
> = {
  needed: {
    'agent-confirmation': true,
    'agent-completed': false,
    'agent-failed': true,
  },
  all: {
    'agent-confirmation': true,
    'agent-completed': true,
    'agent-failed': true,
  },
};

function presetFor(status: NotificationStatus): NotificationPreset {
  if (
    !status.enabled ||
    (!status.categories['agent-confirmation'] &&
      !status.categories['agent-completed'] &&
      !status.categories['agent-failed'])
  ) {
    return 'off';
  }
  return status.categories['agent-completed'] ? 'all' : 'needed';
}

function isNotificationPreset(value: string): value is NotificationPreset {
  return value === 'off' || value === 'needed' || value === 'all';
}

const queryKey = ['settings', 'notifications'] as const;

export function NotificationsGroup({ port }: { port: NotificationPreferencesPort }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey, queryFn: () => port.read(), retry: false });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<NotificationPreset | null>(null);
  useEffect(
    () =>
      port.onChanged((status) => {
        client.setQueryData(queryKey, status);
      }),
    [client, port],
  );
  const applyPreset = async (preset: NotificationPreset) => {
    const current = client.getQueryData<NotificationStatus>(queryKey) ?? query.data;
    if (!current || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      let latest = current;
      if (preset === 'off') {
        if (latest.enabled) {
          latest = await port.setEnabled(false);
        }
      } else {
        const target = PRESET_CATEGORIES[preset];
        for (const kind of ['agent-confirmation', 'agent-completed', 'agent-failed'] as const) {
          if (latest.categories[kind] !== target[kind]) {
            latest = await port.setCategory(kind, target[kind]);
          }
        }
        if (!latest.enabled) {
          latest = await port.setEnabled(true);
        }
      }
      client.setQueryData(queryKey, latest);
    } catch {
      setFailed(preset);
    } finally {
      setBusy(false);
    }
  };
  const status = query.data;
  const preset = status ? presetFor(status) : 'needed';
  // Use the shared Settings grammar: system failures stay quiet, disabled
  // choices recede, and OS guidance belongs below the list.
  return (
    <SettingsGroup
      title="Notifications"
      hint={
        status &&
        (!status.supported
          ? 'System notifications are unavailable on this device.'
          : preset === 'off'
            ? 'Stopped chats and background alerts stay quiet.'
            : 'System notification settings and Do Not Disturb also apply.')
      }
    >
      <SettingsList>
        {(!status || query.isError) && (
          <SettingsMessage
            message={
              query.isError
                ? 'Notification preferences could not be loaded.'
                : 'Loading notification preferences…'
            }
            {...(query.isError
              ? {
                  onRetry: () => {
                    void query.refetch();
                  },
                }
              : {})}
          />
        )}
        {status && (
          <>
            <SettingsRow
              title="Desktop notifications"
              titleTone={!status.supported ? 'muted' : 'default'}
              detail={PRESET_DETAIL[preset]}
              trail={
                <Select
                  disabled={busy || !status.supported}
                  items={PRESET_OPTIONS}
                  onValueChange={(value) => {
                    if (isNotificationPreset(value)) {
                      void applyPreset(value);
                    }
                  }}
                  size="compact"
                  value={preset}
                >
                  <SelectTrigger aria-label="Desktop notifications" className="w-48" />
                  <SelectContent>
                    {PRESET_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            />
            <NotificationSystemSettings port={port} settings={status.systemSettings} />
            {status.delivery === 'failed' && (
              <SettingsMessage message="The last notification could not be delivered. Check StashBase in your system notification settings." />
            )}
            {failed && (
              <SettingsMessage
                message="Notification preferences could not be saved."
                onRetry={() => {
                  void applyPreset(failed);
                }}
              />
            )}
          </>
        )}
      </SettingsList>
    </SettingsGroup>
  );
}

function NotificationSystemSettings({
  port,
  settings,
}: {
  port: NotificationPreferencesPort;
  settings: NotificationStatus['systemSettings'];
}) {
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const open = async () => {
    if (opening) return;
    setOpening(true);
    setFailed(false);
    try {
      await port.openSettings();
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  };
  return (
    <>
      <SettingsRow
        title="System permission"
        detail={`Permission cannot be checked here. To allow notifications after declining: ${settings.instructions}`}
        trail={
          settings.canOpen && (
            <Button
              variant="tertiary"
              size="compact"
              disabled={opening}
              loading={opening}
              onClick={() => {
                void open();
              }}
            >
              Open system settings
            </Button>
          )
        }
      />
      {failed && (
        <SettingsMessage
          message="System settings could not be opened. Follow the steps above to open them manually."
          {...(settings.canOpen
            ? {
                onRetry: () => {
                  void open();
                },
              }
            : {})}
        />
      )}
    </>
  );
}
