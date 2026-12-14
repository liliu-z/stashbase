/** Where the document in front lives: its project, the folders under it, and
 *  its own name, in the quiet 40px header row above the page. Tabs show only a
 *  name, so this is what tells two files of one name apart. Each folder is a
 *  button that shows that folder in Files; the project and the document itself
 *  are only read. A file opened from outside the project names its directory
 *  and offers nothing to reveal, because the tree does not hold it. */
import { Fragment } from 'react';

import { sourceName } from '@/features/documents/domain/document';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { useSize } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { isExternalSource } from '@/shared/domain/external-source';
import type { SourceReference } from '@/shared/domain/source-reference';
import { basePathName } from '@/shared/utils/file-path';

interface Crumb {
  label: string;
  /** The project-relative folder a button reveals; absent, the crumb is text. */
  folder?: string;
}

/** The project and each folder above the document, outermost first. */
function breadcrumbTrail(source: SourceReference): Crumb[] {
  const path = source.path.replace(/\\/gu, '/');
  const cut = path.lastIndexOf('/');
  // An absolute path keeps the separators the system wrote it with.
  if (isExternalSource(source)) return cut > 0 ? [{ label: source.path.slice(0, cut) }] : [];
  const folders = cut > 0 ? path.slice(0, cut).split('/') : [];
  return [
    { label: basePathName(source.folderPath) },
    ...folders.map((label, index) => ({ folder: folders.slice(0, index + 1).join('/'), label })),
  ];
}

export function DocumentBreadcrumb({
  className,
  onRevealFolder,
  source,
}: {
  className?: string | undefined;
  /** Shows a project-relative folder in Files. Absent, folders are text. */
  onRevealFolder?: ((folder: string) => void) | undefined;
  source: SourceReference;
}) {
  const sizeClasses = useSize();
  const shape = useShape();
  const trail = breadcrumbTrail(source);
  const name = sourceName(source);
  return (
    <nav
      aria-label="Document location"
      className={cn(
        'flex min-w-0 items-center text-muted-foreground',
        sizeClasses.caption,
        className,
      )}
    >
      <ol className="flex min-w-0 items-center gap-1.5">
        {trail.map(({ folder, label }, index) => (
          // The outer folders give way first, so the document's own name and
          // the folder nearest it stay readable in a narrow pane.
          <Fragment key={folder ?? `root-${index}`}>
            <li
              className="flex min-w-0 items-center"
              style={{ flexShrink: trail.length - index + 1 }}
            >
              {folder !== undefined && onRevealFolder ? (
                <button
                  className={cn(
                    '-mx-1 min-w-0 cursor-pointer truncate px-1 py-0.5 leading-snug transition-colors duration-fast hover:bg-hover hover:text-foreground',
                    shape.mark,
                    focusRing(),
                  )}
                  onClick={() => onRevealFolder(folder)}
                  title={`Show ${folder} in Files`}
                  type="button"
                >
                  {label}
                </button>
              ) : (
                <span className="min-w-0 truncate py-0.5 leading-snug" title={label}>
                  {label}
                </span>
              )}
            </li>
            <li
              aria-hidden="true"
              className="flex shrink-0 items-center text-muted-foreground/40 select-none"
            >
              /
            </li>
          </Fragment>
        ))}
        <li className="flex min-w-0 shrink items-center">
          <span
            aria-current="page"
            className="min-w-0 truncate py-0.5 leading-snug font-medium text-foreground/85"
            title={name}
          >
            {name}
          </span>
        </li>
      </ol>
    </nav>
  );
}
