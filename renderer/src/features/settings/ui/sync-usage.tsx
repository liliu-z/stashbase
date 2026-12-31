/** Account usage and projected capacity displays use the same units and quota dimensions. */
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { ShareTransfer } from '@/features/settings/application/share-ports';
import type {
  SyncQuotaDimension,
  SyncTransferProgress,
  SyncUsage,
  SyncStatusView,
} from '@/features/settings/application/sync-ports';
import { useClipboardCopy } from '@/shared/ui/clipboard';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import { diagnosticReason, syncText as t } from './sync-copy';

export const syncBytes = (value: string | number) => {
  const number = Number(value);
  const unit =
    number >= 1_000_000_000
      ? 'gigabyte'
      : number >= 1_000_000
        ? 'megabyte'
        : number >= 1_000
          ? 'kilobyte'
          : 'byte';
  const scale = { gigabyte: 1_000_000_000, megabyte: 1_000_000, kilobyte: 1_000, byte: 1 };
  return new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit,
    maximumFractionDigits: 2,
  }).format(number / scale[unit]);
};

const count = (value: number | undefined) =>
  value === undefined ? t('Unknown') : value.toLocaleString();

const dimensions: Record<SyncQuotaDimension, string> = {
  projects: 'Synced projects',
  files: 'Live files',
  bytes: 'Storage',
};

export function quotaDimensions(exceeded?: SyncQuotaDimension[]) {
  return exceeded?.length
    ? exceeded.map((dimension) => t(dimensions[dimension])).join(' · ')
    : undefined;
}

export function quotaOverage(usage: SyncUsage, atLimit = false): SyncQuotaDimension[] {
  const over = (value: number | bigint, limit: number | bigint) =>
    atLimit ? value >= limit : value > limit;
  const exceeded: SyncQuotaDimension[] = [];
  if (usage.projectLimit !== undefined && over(usage.projectCount, usage.projectLimit))
    exceeded.push('projects');
  if (
    usage.fileLimit !== undefined &&
    usage.fileCount !== undefined &&
    over(usage.fileCount, usage.fileLimit)
  )
    exceeded.push('files');
  if (over(BigInt(usage.usedBytes), BigInt(usage.limitBytes))) exceeded.push('bytes');
  return exceeded;
}

export function SyncUsageProjection({
  current,
  projected,
}: {
  current: SyncUsage;
  projected?: SyncUsage | undefined;
}) {
  const rows = [
    {
      title: t('Synced projects'),
      current: count(current.projectCount),
      projected: count(projected?.projectCount),
      limit: count(current.projectLimit),
    },
    {
      title: t('Live files'),
      current: count(current.fileCount),
      projected: count(projected?.fileCount),
      limit: count(current.fileLimit),
    },
    {
      title: t('Storage'),
      current: syncBytes(current.usedBytes),
      projected: projected ? syncBytes(projected.usedBytes) : t('Unknown'),
      limit: syncBytes(current.limitBytes),
    },
  ];
  return (
    <table className="w-full table-fixed text-caption tabular-nums">
      <thead className="text-muted-foreground">
        <tr>
          {[t('Usage'), t('Current'), t('After'), t('Limit')].map((label) => (
            <th scope="col" key={label} className="p-1 text-start font-normal">
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.title}>
            <th scope="row" className="p-1 text-start font-normal">
              {row.title}
            </th>
            <td className="p-1">{row.current}</td>
            <td className="p-1">{row.projected}</td>
            <td className="p-1">{row.limit}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function limitLabel(used: bigint, limit: bigint) {
  if (used > limit) return t('Over limit');
  if (used === limit) return t('At limit');
  return used * 10n >= limit * 9n ? t('Near limit') : undefined;
}

const usable = (n: string | number | bigint, bytes: boolean) =>
  bytes ? syncBytes(String(n)) : n.toLocaleString();
function capacity(used?: string | number, limit?: string | number) {
  const bytes = typeof used === 'string';
  if (used === undefined) return t('Unknown');
  const formatted = usable(used, bytes);
  if (limit === undefined) return formatted + ' / ' + t('Unknown');
  const available = BigInt(limit) - BigInt(used);
  return [
    formatted + ' / ' + usable(limit, bytes),
    t('Remaining') + ' ' + usable(available > 0n ? available : 0n, bytes),
    limitLabel(BigInt(used), BigInt(limit)),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function TransferUsage({ usage }: { usage: ShareTransfer }) {
  const reset = Date.parse(usage.resetAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!(reset > now)) return;
    // A billing month can be longer than the maximum browser timeout.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(reset - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [now, reset]);
  if (!(reset > now))
    return (
      <p>
        {t('Account public transfer')} · {t('Unknown')}
      </p>
    );
  return (
    <div className="space-y-1 text-caption text-muted-foreground tabular-nums">
      <p>
        {[
          t('Account public transfer'),
          syncBytes(usage.used) + ' / ' + syncBytes(usage.limit),
          limitLabel(BigInt(usage.used) + BigInt(usage.reserved), BigInt(usage.limit)),
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <p>
        {t('Reserved')} · {syncBytes(usage.reserved)} · {t('Resets (UTC)')}{' '}
        {new Date(reset).toISOString()}
      </p>
    </div>
  );
}

export function SyncUsageRows({
  usage,
  checkedAt,
  sharing,
}: {
  usage: SyncUsage;
  checkedAt?: string;
  sharing?: boolean | undefined;
}) {
  const { syncBytes: sync, publishBytes: publish } = usage;
  const consistent =
    sync !== undefined &&
    publish !== undefined &&
    BigInt(sync) + BigInt(publish) === BigInt(usage.usedBytes);
  return (
    <>
      {usage.access === 'retrieve' && (
        <SettingsRow
          title={t(
            'Read-only access. You can retrieve cloud files. Local changes stay on this device.',
          )}
        />
      )}
      <SettingsRow
        title={t('Synced projects')}
        detail={capacity(usage.projectCount, usage.projectLimit)}
      />
      <SettingsRow title={t('Live files')} detail={capacity(usage.fileCount, usage.fileLimit)} />
      <SettingsRow title={t('Cloud storage')} detail={capacity(usage.usedBytes, usage.limitBytes)}>
        <p className="text-caption text-muted-foreground tabular-nums">
          {t('Sync storage')} · {consistent ? syncBytes(sync) : t('Unknown')} ·{' '}
          {t('Publish storage')} · {consistent ? syncBytes(publish) : t('Unknown')}
        </p>
        <p className="mt-1 text-caption text-muted-foreground">
          {t(
            quotaOverage(usage).length
              ? 'Over the plan limit. Cloud files stay readable. Reduce usage or upgrade before adding more.'
              : 'Sync and Publish share storage. Disconnecting, clearing downloads or stopping sharing frees no space. Review cloud removal or retire a publication to free space.',
          )}
        </p>
      </SettingsRow>
      {sharing && usage.shareTransfer && (
        <SettingsRow title={<TransferUsage usage={usage.shareTransfer} />} />
      )}
      {checkedAt && (
        <SettingsRow title={t('Last checked')} detail={new Date(checkedAt).toLocaleString()} />
      )}
    </>
  );
}

export function SyncTransferProgressRow({ progress }: { progress: SyncTransferProgress }) {
  return (
    <SettingsRow
      title={t('First transfer')}
      detail={`${progress.filesTransferred.toLocaleString()} / ${progress.totalFiles.toLocaleString()} ${t('files')} · ${syncBytes(progress.bytesTransferred)} / ${syncBytes(progress.totalBytes)}`}
    >
      <progress
        aria-label={t('First transfer')}
        className="h-2 w-full"
        max={Math.max(1, progress.totalFiles)}
        value={Math.min(progress.filesTransferred, progress.totalFiles)}
      />
    </SettingsRow>
  );
}

export function SyncQuotaRow({
  exceeded,
  projection,
  onManage,
  onUpgrade,
}: {
  exceeded: SyncQuotaDimension[] | undefined;
  projection: SyncUsage | undefined;
  onManage: () => void;
  onUpgrade: () => void;
}) {
  return (
    <SettingsRow
      title={t('Plan limit reached')}
      detail={quotaDimensions(exceeded) ?? t('Affected limit unknown')}
    >
      <RefusedUsage projection={projection} />
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={onManage}>
          {t('Manage synced projects')}
        </Button>
        <Button variant="secondary" onClick={onUpgrade}>
          {t('Upgrade')}
        </Button>
      </div>
    </SettingsRow>
  );
}

function RefusedUsage({ projection }: { projection: SyncUsage | undefined }) {
  return (
    <p className="mb-2 text-caption text-muted-foreground">
      {projection
        ? [
            t('After the refused transfer'),
            t('Synced projects') + ' ' + count(projection.projectCount),
            t('Live files') + ' ' + count(projection.fileCount),
            t('Storage') + ' ' + syncBytes(projection.usedBytes),
          ].join(' · ')
        : t('Projected usage unknown')}{' '}
      {t('Check account usage, reduce pending additions or upgrade, then retry.')}
    </p>
  );
}

export function SyncLocalRecoveryGroups({
  status,
  busy,
  hasPreview,
  onRecover,
}: {
  status: SyncStatusView;
  busy: boolean;
  hasPreview: boolean;
  onRecover(): void;
}) {
  if (status.binding) return null;
  return (
    <>
      {status.pendingPublication && !hasPreview && (
        <SettingsGroup>
          <SettingsList>
            <SettingsRow
              title={t('Previous setup needs review')}
              detail={`${status.pendingPublication.name} · ${new Date(status.pendingPublication.createdAt).toLocaleString()}`}
            >
              <p className="text-caption text-muted-foreground">
                {t('Review this folder and synced projects before retrying.')}
              </p>
              {status.pendingPublication.project && (
                <p className="text-caption break-all select-text">
                  {status.pendingPublication.project}
                </p>
              )}
            </SettingsRow>
          </SettingsList>
        </SettingsGroup>
      )}
      {Boolean(status.detached) && (
        <SettingsGroup title={t('Saved recovery files')}>
          <SettingsList>
            <SettingsRow
              title={status.detached + ' ' + t('pending snapshots retained')}
              detail={t('Recover copies into this local project before connecting again.')}
              trail={
                <Button disabled={busy} onClick={onRecover}>
                  {t('Recover local copies')}
                </Button>
              }
            />
          </SettingsList>
        </SettingsGroup>
      )}
    </>
  );
}

export function SyncDiagnostics({ status }: { status: SyncStatusView }) {
  const binding = status.binding;
  const date = binding?.checkedAt ? Date.parse(binding.checkedAt) : NaN;
  // Never copy a raw error, a path, or any account or project identifiers.
  const report = JSON.stringify({
    surface: 'desktop-sync',
    clientVersion: status.clientVersion?.match(/^\d+\.\d+\.\d+$/)?.[0],
    status: binding?.status,
    code: diagnosticReason(binding?.reason),
    checkedAt: Number.isFinite(date) ? new Date(date).toISOString() : undefined,
    pending: binding?.pending,
    skipped: binding?.skips?.length,
    recovery: binding?.recovery?.length,
    exceeded: binding?.exceeded,
  });
  const { copy, copied } = useClipboardCopy(report);
  return (
    <SettingsRow
      title={t('Sync diagnostics')}
      detail={t('Status, version, counts and times only.')}
      trail={
        <Button variant="secondary" onClick={copy}>
          {t(copied ? 'Copied' : 'Copy diagnostics')}
        </Button>
      }
    />
  );
}
