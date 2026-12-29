import { lazy } from 'react';

import { DocumentAssetError } from '@/features/documents/application/ports';
import { AssetSurface } from '@/features/documents/ui/source/asset';
import type { DocumentViewerProps } from '@/features/documents/ui/source/viewer';
import { isExternalSource } from '@/shared/domain/external-source';

const MediaDocument = lazy(async () => {
  const module = await import('@/features/documents/ui/media/document');
  return { default: module.MediaDocument };
});

export default function AudioViewer({
  active,
  assetApi,
  mediaTranscriptApi,
  name,
  navigation,
  onNavigate,
  runtime,
  status,
}: DocumentViewerProps<'assetApi' | 'mediaTranscriptApi' | 'navigation' | 'onNavigate'>) {
  return (
    <AssetSurface active={active} api={assetApi} name={name} runtime={runtime} status={status}>
      {({ asset, retry }) =>
        asset.kind === 'media' ? (
          <MediaDocument
            active={active}
            isExternal={isExternalSource(runtime.scope.source)}
            key={asset.version}
            name={name}
            navigation={navigation}
            onNavigate={onNavigate}
            path={runtime.scope.source.path}
            resource={asset}
            source={runtime.scope.source}
            tabId={runtime.scope.id}
            transcriptApi={mediaTranscriptApi}
          />
        ) : (
          status({
            error: new DocumentAssetError('invalid-response', `${name} is not a playable asset.`),
            name,
            retry,
          })
        )
      }
    </AssetSurface>
  );
}
