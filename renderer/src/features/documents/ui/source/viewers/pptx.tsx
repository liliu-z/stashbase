import { PptxDocument } from '@/features/documents/ui/pptx/document';
import type { DocumentViewerProps } from '@/features/documents/ui/source/viewer';

export default function PptxViewer({
  active,
  navigation,
  onAskAgent,
  onReveal,
  pptxPreviewApi,
  revealLabel,
  runtime,
  status,
}: DocumentViewerProps<
  'navigation' | 'onAskAgent' | 'onReveal' | 'pptxPreviewApi' | 'revealLabel'
>) {
  return (
    <PptxDocument
      active={active}
      api={pptxPreviewApi}
      navigation={navigation}
      onAskAgent={onAskAgent}
      onReveal={onReveal}
      revealLabel={revealLabel}
      runtime={runtime}
      status={status}
    />
  );
}
