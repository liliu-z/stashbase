import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { FilenameLabel } from '@/shared/ui/filename-label';
import { basePathName, parentPathOf } from '@/shared/utils/file-path';

/** A changed file as its row names it: the type glyph, the file's name, and
 *  the folder it sits in. `shownPath` is where the reader knows the file when
 *  that differs from the path the runtime reported. */
export function ChangedFileLabel({
  iconSize,
  layout = 'name-first',
  path,
  shownPath = path,
}: {
  iconSize: number;
  layout?: 'name-first' | 'path-first';
  path: string;
  shownPath?: string | undefined;
}) {
  const directory = parentPathOf(shownPath);
  const filename = basePathName(path);
  if (layout === 'path-first') {
    return (
      <span className="flex min-w-0 flex-1 items-baseline" title={path}>
        {directory && <span className="min-w-0 truncate text-muted-foreground">{directory}/</span>}
        <FilenameLabel
          className="max-w-full shrink-0 font-medium text-foreground"
          name={filename}
        />
      </span>
    );
  }
  return (
    <>
      <FileTypeIcon
        aria-hidden="true"
        className="shrink-0 text-muted-foreground"
        path={path}
        size={iconSize}
      />
      <FilenameLabel
        className="max-w-full shrink-0 font-medium text-foreground"
        name={filename}
        title={path}
      />
      {directory && (
        <span className="min-w-0 truncate text-muted-foreground" title={path}>
          {directory}
        </span>
      )}
    </>
  );
}
