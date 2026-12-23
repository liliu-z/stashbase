import { lazy } from 'react';

import { MarkdownDocument } from '@/features/documents/ui/markdown/document';
import { TextSurface } from '@/features/documents/ui/source/text';
import type { DocumentViewerProps } from '@/features/documents/ui/source/viewer';

const PlainTextEditor = lazy(async () => {
  const module = await import('@/features/documents/ui/source/plain-text-source');
  return { default: module.PlainTextEditor };
});

export default function MarkdownViewer({
  active,
  assetApi,
  exportApi,
  name,
  navigation,
  onAskAgent,
  referencedPassages,
  onNavigate,
  onOpenExternal,
  renderReadingControl,
  revealLabel,
  runtime,
  sourceApi,
  status,
}: DocumentViewerProps<
  | 'assetApi'
  | 'navigation'
  | 'exportApi'
  | 'onAskAgent'
  | 'referencedPassages'
  | 'onNavigate'
  | 'onOpenExternal'
  | 'renderReadingControl'
  | 'revealLabel'
  | 'sourceApi'
>) {
  return (
    <TextSurface
      active={active}
      editorLabel="Markdown editor"
      name={name}
      runtime={runtime}
      sourceApi={sourceApi}
      status={status}
    >
      {(surface) =>
        surface.editor?.save.kind === 'merging' ? (
          // Conflict markers (`=======`, `>>>>>>>`) are valid Setext heading and
          // nested-blockquote Markdown syntax, so merging edits raw source text
          // until Finish merge saves a clean Markdown document.
          <PlainTextEditor
            active={active}
            name={name}
            navigation={navigation}
            runtime={runtime}
            text={surface}
          />
        ) : (
          <MarkdownDocument
            // Milkdown refuses outside text while the document is dirty, which is
            // right for a refetch and wrong for a restored draft; a restore remounts.
            active={active}
            canChangeMode={surface.access === 'editable' && surface.editor !== null}
            dirty={surface.editor !== null && surface.editor.value !== surface.editor.baseline}
            holdEdits={runtime.holdEdits}
            mode={surface.markdownMode}
            name={name}
            navigation={navigation}
            onAskAgent={onAskAgent}
            referencedPassages={referencedPassages}
            onChange={surface.onChange}
            onExport={
              exportApi
                ? (format, signal) => {
                    runtime.settleEdits();
                    const state = runtime.store.getState();
                    return exportApi.export(
                      {
                        format,
                        markdown: state.editor?.value ?? surface.value,
                        name,
                        source: runtime.scope.source,
                      },
                      signal,
                    );
                  }
                : undefined
            }
            onRevealExport={exportApi ? (receiptId) => void exportApi.reveal(receiptId) : undefined}
            revealLabel={revealLabel}
            onModeChange={(mode) => runtime.setMarkdownMode(mode)}
            onNavigate={onNavigate}
            onOpenExternal={onOpenExternal}
            readingControl={renderReadingControl?.()}
            readOnly={surface.readOnly || surface.markdownMode === 'reading'}
            resolveAssetUrl={assetApi.assetUrl}
            revision={{
              onPending: runtime.publishRevisionCount,
              state: surface.revision,
            }}
            source={runtime.scope.source}
            tabId={runtime.scope.id}
            value={surface.value}
          />
        )
      }
    </TextSurface>
  );
}
