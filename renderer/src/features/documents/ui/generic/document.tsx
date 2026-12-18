/**
 * The honest fallback viewer: a name StashBase claims no format for still
 * opens, showing either bounded read-only text or a placeholder that names
 * what the file is and offers to reveal it on disk.
 */
import { useCallback, type ReactNode } from 'react';

import {
  documentFailure,
  GENERIC_PREVIEW_MESSAGES,
} from '@/features/documents/application/failure-messages';
import {
  GenericFilePreviewError,
  type GenericFilePreviewPort,
} from '@/features/documents/application/ports';
import { genericFilePreviewQuery } from '@/features/documents/application/queries';
import type { LoadSpreadsheet } from '@/features/documents/domain/generic-preview';
import { CodeEditorDocument } from '@/features/documents/ui/code-editor/document';
import {
  FilePreviewContent,
  FilePreviewFallback,
  type FilePreviewDocumentProps,
  useFilePreview,
} from '@/features/documents/ui/file-preview-fallback';
import { SpreadsheetDocument } from '@/features/documents/ui/spreadsheet/document';

import { genericPreviewCopy } from './presentation';

export type GenericFileDocumentProps = FilePreviewDocumentProps<GenericFilePreviewPort>;

export function GenericFileDocument({
  active,
  api,
  navigation,
  onAskAgent,
  onReveal,
  revealLabel,
  runtime,
  status,
}: GenericFileDocumentProps) {
  const { name, preview, retry, reveal } = useFilePreview(
    genericFilePreviewQuery(api, runtime.scope),
    {
      active,
      runtime,
      onReveal,
    },
  );
  const version = preview.data?.kind === 'spreadsheet' ? preview.data.version : undefined;
  const loadSpreadsheet = useCallback<LoadSpreadsheet>(
    async (view, signal) => {
      const result = await api.load(runtime.scope.source, signal, view);
      if (result.kind !== 'spreadsheet' || result.version !== version)
        throw new Error('Workbook unavailable or changed.');
      return result.workbook;
    },
    [api, runtime.scope.source, version],
  );

  if (preview.isPending) return <>{status({ name })}</>;

  if (!preview.data) {
    const formatSpecific =
      preview.error instanceof GenericFilePreviewError && preview.error.kind === 'not-generic';
    return (
      <FilePreviewFallback
        description={
          formatSpecific
            ? GENERIC_PREVIEW_MESSAGES['not-generic']
            : documentFailure<'not-generic' | 'missing'>(
                preview.error,
                'GenericFilePreviewError',
                GENERIC_PREVIEW_MESSAGES,
              ).message
        }
        title={formatSpecific ? name : `Could not inspect ${name}`}
        reveal={reveal}
        revealLabel={revealLabel}
        hideActions={formatSpecific}
        onRetry={retry}
      />
    );
  }

  let content: ReactNode;
  if (preview.data.kind === 'spreadsheet') {
    content = (
      <SpreadsheetDocument
        key={preview.data.version}
        load={loadSpreadsheet}
        active={active}
        navigation={navigation}
        onAskAgent={
          onAskAgent && ((text) => onAskAgent({ markdown: text, source: runtime.scope.source }))
        }
        tabId={runtime.scope.id}
        workbook={preview.data.workbook}
      />
    );
  } else if (preview.data.kind === 'text') {
    content = (
      <CodeEditorDocument
        active={active}
        ariaLabel={`Read-only ${name} source`}
        content={preview.data.content}
        language={{ fileName: preview.data.name, kind: 'filename' }}
        navigation={navigation}
        onChange={() => undefined}
        readOnly
        runtime={runtime}
      />
    );
  } else {
    content = (
      <FilePreviewFallback
        {...genericPreviewCopy(preview.data)}
        file={preview.data}
        reveal={reveal}
        revealLabel={revealLabel}
      />
    );
  }
  return (
    <FilePreviewContent refreshFailed={preview.isError} onRetry={retry}>
      {content}
    </FilePreviewContent>
  );
}
