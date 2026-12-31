import { mountApplication } from '@/app/bootstrap/startup';
import { createDependencies } from '@/app/dependencies';

import './globals.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('StashBase renderer root is missing');
}

const publishedBase = document
  .querySelector('meta[name="stashbase-published-base"]')
  ?.getAttribute('content');

if (publishedBase) {
  void import('@/app/published/mount').then(({ mountPublishedViewer }) => {
    mountPublishedViewer(root, publishedBase);
  });
} else {
  mountApplication(root, createDependencies);
}
