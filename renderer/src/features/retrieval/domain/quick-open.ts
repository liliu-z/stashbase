import {
  isRetrievableViewerFormat,
  isSearchableProjectFile,
  type ViewerFormat,
} from '@/contracts/file-formats';
import { matchFilePath } from '@/contracts/file-match';
import type { SourceReference } from '@/shared/domain/source-reference';
import { basePathName, parentPathOf } from '@/shared/utils/file-path';

type QuickOpenAction = 'open' | 'reveal';
type QuickOpenRetrievalAccess = 'included' | 'excluded';

/** Whether retrieval reaches a file of this format/path. Supported workbooks
 *  (`.xlsx`, `.ods`) and non-binary generic text files stay searchable, whereas
 *  images, known binary containers, and Office lock files stay excluded. */
export function retrievalAccessFor(format: ViewerFormat, path?: string): QuickOpenRetrievalAccess {
  const reachable = path
    ? isSearchableProjectFile(path, format)
    : isRetrievableViewerFormat(format);
  return reachable ? 'included' : 'excluded';
}

export interface QuickOpenSource {
  action: QuickOpenAction;
  retrievalAccess: QuickOpenRetrievalAccess;
  source: SourceReference;
}

export interface QuickOpenItem extends QuickOpenSource {
  basename: string;
  parentPath: string;
  score: number;
}

export type QuickOpenNavigationIntent =
  | { type: 'open-source'; source: SourceReference }
  | { type: 'reveal-source'; source: SourceReference };

function pathParts(path: string): { basename: string; parentPath: string } {
  return { basename: basePathName(path), parentPath: parentPathOf(path) };
}

function compareQuickOpenItems(left: QuickOpenItem, right: QuickOpenItem): number {
  return (
    right.score - left.score ||
    left.basename.localeCompare(right.basename, undefined, { sensitivity: 'base' }) ||
    left.source.path.localeCompare(right.source.path, undefined, { sensitivity: 'base' })
  );
}

function mergeRankedItems(left: QuickOpenItem[], right: QuickOpenItem[]): QuickOpenItem[] {
  const merged: QuickOpenItem[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  for (;;) {
    const nextLeft = left[leftIndex];
    const nextRight = right[rightIndex];
    if (nextLeft === undefined || nextRight === undefined) break;
    if (compareQuickOpenItems(nextLeft, nextRight) <= 0) {
      merged.push(nextLeft);
      leftIndex += 1;
    } else {
      merged.push(nextRight);
      rightIndex += 1;
    }
  }
  return merged.concat(left.slice(leftIndex), right.slice(rightIndex));
}

function rankItems(items: QuickOpenItem[]): QuickOpenItem[] {
  if (items.length < 2) return items;
  const middle = Math.floor(items.length / 2);
  return mergeRankedItems(rankItems(items.slice(0, middle)), rankItems(items.slice(middle)));
}

export function rankQuickOpenSources(
  sources: readonly QuickOpenSource[],
  query: string,
): QuickOpenItem[] {
  const normalized = query.trim();
  const items = sources
    .map((source) => {
      const { basename, parentPath } = pathParts(source.source.path);
      if (!normalized) return { ...source, basename, parentPath, score: 0 };

      const matched = matchFilePath(source.source.path, normalized, { allowFuzzy: true });
      if (!matched) return null;

      return {
        ...source,
        basename,
        parentPath,
        score: matched.score,
      };
    })
    .filter((item): item is QuickOpenItem => item !== null);
  return rankItems(items);
}

export function quickOpenNavigationIntent(item: QuickOpenItem): QuickOpenNavigationIntent {
  return item.action === 'open'
    ? { type: 'open-source', source: item.source }
    : { type: 'reveal-source', source: item.source };
}
