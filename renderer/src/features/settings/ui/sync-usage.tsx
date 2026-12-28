/** Account usage and projected capacity displays use the same units and quota dimensions. */
import type { SyncQuotaDimension, SyncUsage } from '@/features/settings/application/sync-ports';

import { SettingsRow } from './rows';
import { syncText as t } from './sync-copy';

export const syncBytes = (value: string | number) => {
  const number = Number(value);
  const gigabytes = number >= 1_000_000_000;
  return new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit: gigabytes ? 'gigabyte' : 'megabyte',
    maximumFractionDigits: 2,
  }).format(number / (gigabytes ? 1_000_000_000 : 1_000_000));
};

const count = (value: number | undefined) =>
  value === undefined ? t('Unknown') : value.toLocaleString();

const dimensions: Record<SyncQuotaDimension, string> = {
  projects: 'Published projects',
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
      title: t('Published projects'),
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

export function SyncUsageRows({ usage, checkedAt }: { usage: SyncUsage; checkedAt?: string }) {
  return (
    <>
      <SettingsRow
        title={t('Published projects')}
        detail={`${count(usage.projectCount)} / ${count(usage.projectLimit)}`}
      />
      <SettingsRow
        title={t('Live files')}
        detail={`${count(usage.fileCount)} / ${count(usage.fileLimit)}`}
      />
      <SettingsRow
        title={t('Storage')}
        detail={`${syncBytes(usage.usedBytes)} / ${syncBytes(usage.limitBytes)}`}
      />
      {checkedAt && (
        <SettingsRow title={t('Last checked')} detail={new Date(checkedAt).toLocaleString()} />
      )}
    </>
  );
}
