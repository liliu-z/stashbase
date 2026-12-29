/** Data contracts for the read-only StashBase Web Edition published viewer. */
import type { PublishedManifestFile } from '@/features/documents/public';

export interface PublishedManifest {
  readonly title: string;
  readonly slug: string;
  readonly updatedAt: string;
  readonly mode?: 'local-mock' | 'hosted';
  readonly files: readonly PublishedManifestFile[];
}

export interface PublishedChatCitation {
  readonly path: string;
  readonly snippet: string;
  readonly line: number;
}

export interface PublishedChatReply {
  readonly answer: string;
  readonly citations: readonly PublishedChatCitation[];
}

export const PUBLISHED_FOLDER_SCOPE = 'published';
export const PUBLISHED_READONLY_ACTIVE_SCOPE = '__published_readonly__';
