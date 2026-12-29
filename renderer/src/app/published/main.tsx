import '@/globals.css';

import { mountPublishedViewer } from './mount';

const root = document.getElementById('root');

if (!root) {
  throw new Error('StashBase published viewer root is missing');
}

const publishedBase = document
  .querySelector('meta[name="stashbase-published-base"]')
  ?.getAttribute('content');

if (!publishedBase) {
  throw new Error('StashBase published viewer base URL meta tag is missing');
}

mountPublishedViewer(root, publishedBase);
