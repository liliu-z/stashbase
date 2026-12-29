/** Mounts the read-only StashBase Published Web Edition inside the standard Providers tree. */
import { createRoot, type Root } from 'react-dom/client';

import { Providers } from '@/app/providers';

import { PublishedViewerApp } from './published-viewer-app';

export function mountPublishedViewer(rootElement: HTMLElement, baseUrl: string): Root {
  const root = createRoot(rootElement);
  root.render(
    <Providers>
      <PublishedViewerApp baseUrl={baseUrl} />
    </Providers>,
  );
  return root;
}
