/**
 * Files dropped on the Documents pane, bound to the window's document tabs.
 *
 * A dropped file opens where it is, in a tab of its own; a file already in a
 * project opens as itself. While that tab is active, Chat's automatic current
 * document context already includes it, so no separate dropped-card binding is
 * maintained. Closing the tab ends the read grant.
 * Nothing here copies, prepares, or indexes a file: a file that cannot open in
 * place is refused, and Files remains where a file is copied into the project.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { openDocument } from '@/app/workflows/open-document';
import type {
  DocumentDropNotice,
  DocumentTabsRuntime,
  ExternalFileOpening,
  ExternalFilePort,
} from '@/features/documents/public';
import type { WorkspaceRuntime } from '@/features/workspace/public';
import { externalFileToken } from '@/shared/domain/external-source';
import type { SourceReference } from '@/shared/domain/source-reference';

export interface ExternalFiles {
  /** The account of the last drop that did not fully open, or null. */
  notice: DocumentDropNotice | null;
  /** Absent where a dropped file has no location, as in the web build. */
  dropFiles?: ((files: File[]) => void) | undefined;
}

type Refusal = Extract<ExternalFileOpening, { kind: 'refused' }>;
type Refused = Pick<Refusal, 'name' | 'reason'>;

function sourceKey(source: SourceReference): string {
  return `${source.folderPath}\0${source.path}`;
}

/** A few names, then a count, so one drop of many files stays one line. */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** One message for everything a drop could not open. */
export function droppedFilesMessage(refused: readonly Refused[]): string {
  const named = (reason: Refusal['reason']) =>
    refused.filter((entry) => entry.reason === reason).map((entry) => entry.name);
  const sentences: string[] = [];
  const copy = named('copy-required');
  // Files is where a file joins the project; the drop only names it.
  if (copy.length === 1) {
    sentences.push(`${copy[0]} cannot open here. To add it to the project, drop it on Files.`);
  } else if (copy.length > 1) {
    sentences.push(
      `${copy.length} files cannot open here: ${nameList(copy)}. To add them to the project, drop them on Files.`,
    );
  }
  if (named('directory').length > 0) {
    sentences.push(
      'Folders cannot open here. Drop a folder on Files to copy it into this project, or open it as a project.',
    );
  }
  const failed = [...named('unavailable'), ...named('no-project')];
  if (failed.length === 1) sentences.push(`${failed[0]} could not be opened.`);
  else if (failed.length > 1) {
    sentences.push(`${failed.length} files could not be opened: ${nameList(failed)}.`);
  }
  return sentences.join(' ');
}

export function useExternalFiles({
  documents,
  externalFiles,
  workspace,
}: {
  documents: DocumentTabsRuntime | null;
  externalFiles: ExternalFilePort;
  workspace: WorkspaceRuntime | null;
}): ExternalFiles {
  const [notice, setNotice] = useState<string | null>(null);
  /** External-grant sources opened by a drop, revoked when their tab closes. */
  const granted = useRef(new Map<string, SourceReference>());

  useEffect(() => {
    if (!documents) return;
    const opened = granted.current;
    const unsubscribe = documents.subscribe(() => {
      const open = new Set(documents.openSources().map(sourceKey));
      for (const [key, source] of opened) {
        if (open.has(key)) continue;
        opened.delete(key);
        void externalFiles.revoke(source);
      }
    });
    return () => {
      unsubscribe();
      for (const source of opened.values()) void externalFiles.revoke(source);
      opened.clear();
      setNotice(null);
    };
  }, [documents, externalFiles]);

  const openDropped = useCallback(
    async (source: SourceReference) => {
      if (!workspace || !documents) return false;
      const opened = await openDocument(workspace, documents, source, { preview: false });
      if (!opened) return false;
      if (externalFileToken(source)) granted.current.set(sourceKey(source), source);
      return true;
    },
    [documents, workspace],
  );

  const dropFiles = useCallback(
    (files: File[]) => {
      if (!workspace || !documents) return;
      const folderPath = workspace.scope.folder.path;
      setNotice(null);
      void (async () => {
        const refused: Refused[] = [];
        // In drop order, one at a time, so the last file ends up in front.
        for (const file of files) {
          const opening = await externalFiles.open(file);
          if (opening.kind === 'refused') {
            refused.push(opening);
            continue;
          }
          const source =
            opening.kind === 'external'
              ? opening.source
              : { folderPath: opening.folderPath ?? folderPath, path: opening.path };
          if (!(await openDropped(source))) {
            // A file the pane tried and failed to open is already reported
            // there, with Retry; one drop says each failure once.
            const reported = documents.store.getState().openFailure;
            if (!reported || sourceKey(reported.source) !== sourceKey(source)) {
              refused.push({ name: file.name, reason: 'unavailable' });
            }
          }
        }
        // A drop that outlived its project has nothing left to report on.
        if (refused.length > 0 && !documents.signal.aborted) {
          setNotice(droppedFilesMessage(refused));
        }
      })();
    },
    [documents, externalFiles, openDropped, workspace],
  );

  const view = useMemo<DocumentDropNotice | null>(
    () => (notice ? { message: notice, onDismiss: () => setNotice(null) } : null),
    [notice],
  );

  return {
    notice: view,
    ...(externalFiles.available ? { dropFiles } : {}),
  };
}
