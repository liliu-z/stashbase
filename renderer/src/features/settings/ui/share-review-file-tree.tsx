import { Folder } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { ShareFile } from '@/features/settings/application/share-ports';

import { syncText as t } from './sync-copy';
import { syncBytes } from './sync-usage';

/** Folder-relative inventory for the current pinned page. */
export function ReviewFileTree({
  files,
  busy,
  onRead,
}: {
  files: ShareFile[];
  busy: boolean;
  onRead(file: ShareFile): void;
}) {
  const folders = new Map<string, ShareFile[]>();
  for (const file of files) {
    const parent = file.path.slice(0, Math.max(0, file.path.lastIndexOf('/')));
    const siblings = folders.get(parent) ?? [];
    siblings.push(file);
    folders.set(parent, siblings);
  }
  return (
    <ul className="mt-1 max-h-56 space-y-2 overflow-auto">
      {Array.from(folders, ([path, items]) => (
        <li key={path}>
          {path && (
            <span className="flex items-center gap-1.5 font-medium wrap-anywhere">
              <Folder aria-hidden className="size-3.5 shrink-0" />
              {path}
            </span>
          )}
          <ul className={path ? 'ml-3 border-l border-border pl-2' : ''}>
            {items.map((file) => (
              <li
                key={file.path}
                className="flex flex-wrap items-center justify-between gap-1 border-b border-border py-1"
              >
                <span className="min-w-0 wrap-anywhere">
                  {file.path.split('/').at(-1)} · {syncBytes(file.size)}
                  {(file.kind === 'image' || file.kind === 'pdf') && (
                    <>
                      {' '}
                      · {t(file.kind === 'image' ? 'Image' : 'PDF')} · {t('Cloud version')}{' '}
                      {file.version}
                    </>
                  )}
                </span>
                {(file.kind === 'markdown' || file.kind === 'text') && (
                  <Button
                    size="compact"
                    disabled={busy}
                    variant="secondary"
                    aria-label={t('Open cloud original') + ' · ' + file.path}
                    onClick={() => onRead(file)}
                  >
                    {t('Open cloud original')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
