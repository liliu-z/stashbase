/**
 * Temporary in-memory Indexer shim that keeps MFS Python daemon startup
 * disabled while the remaining MFS removal PRs retire `indexer.mfs.ts`,
 * `mfs-daemon.ts`, and legacy `/api/index-status` fields.
 *
 * Keyword search runs directly in Node (`server/retrieval/grep.ts`) and file
 * preparation runs directly in Node (`server/conversion.ts`), so nothing in
 * the product queries MFS anymore. Tracking accepted document paths and small
 * content hashes in memory preserves accurate `total`/`indexed` readiness
 * counts and reconcile change detection without spawning `stashbase-daemon`
 * or touching `vector-store.nosync`.
 */
import crypto from 'node:crypto';
import { filesystemPath } from './filesystem-path.ts';
import type { Indexer, IndexerStatus, IndexUpsertResult } from './indexer.ts';

interface FolderBucket {
  root: string;
  docs: Map<string, { abs: string; hash: string }>;
}

function contentHash(content: string): string {
  return crypto.createHash('sha1').update(content).digest('hex');
}

export class MemoryIndexer implements Indexer {
  private readonly folders = new Map<string, FolderBucket>();

  private ownerFor(absPath: string): FolderBucket | undefined {
    let best: FolderBucket | undefined;
    for (const bucket of this.folders.values()) {
      if (!filesystemPath.contains(bucket.root, absPath)) continue;
      if (!best || bucket.root.length > best.root.length) best = bucket;
    }
    return best;
  }

  async bindFolder(folder: string): Promise<void> {
    const root = filesystemPath.absolute(folder);
    const id = filesystemPath.identity(root);
    if (!this.folders.has(id)) {
      this.folders.set(id, { root, docs: new Map() });
    }
  }

  async unbindFolder(folder: string): Promise<void> {
    const id = filesystemPath.identity(filesystemPath.absolute(folder));
    this.folders.delete(id);
  }

  async upsertFile(filePath: string, content: string): Promise<IndexUpsertResult> {
    const abs = filesystemPath.absolute(filePath);
    const bucket = this.ownerFor(abs);
    if (!bucket) return { outcome: content.trim() ? 'unchanged' : 'removed' };
    const docId = filesystemPath.identity(abs);
    if (!content.trim()) {
      bucket.docs.delete(docId);
      return { outcome: 'removed' };
    }
    const hash = contentHash(content);
    const previous = bucket.docs.get(docId);
    bucket.docs.set(docId, { abs, hash });
    if (!previous) return { outcome: 'added' };
    return { outcome: previous.hash === hash ? 'unchanged' : 'updated' };
  }

  async upsertConvertedFile(sourceAbs: string, derivedContent: string): Promise<IndexUpsertResult> {
    return this.upsertFile(sourceAbs, derivedContent);
  }

  async deleteFile(filePath: string): Promise<void> {
    const abs = filesystemPath.absolute(filePath);
    const docId = filesystemPath.identity(abs);
    const bucket = this.ownerFor(abs);
    if (bucket) {
      bucket.docs.delete(docId);
      return;
    }
    for (const candidate of this.folders.values()) {
      candidate.docs.delete(docId);
    }
  }

  async deletePathPrefix(prefix: string): Promise<void> {
    const absPrefix = filesystemPath.absolute(prefix);
    const exactBucket = this.folders.get(filesystemPath.identity(absPrefix));
    if (exactBucket) {
      // Removing a project clears only its own bucket and preserves separately
      // bound nested child projects.
      exactBucket.docs.clear();
      return;
    }
    const bucket = this.ownerFor(absPrefix);
    if (!bucket) return;
    for (const [docId, doc] of bucket.docs) {
      if (filesystemPath.contains(absPrefix, doc.abs)) {
        bucket.docs.delete(docId);
      }
    }
  }

  async renameFile(oldPath: string, newPath: string, content: string): Promise<void> {
    await this.deleteFile(oldPath);
    await this.upsertFile(newPath, content);
  }

  async renamePathPrefix(
    oldPrefix: string,
    _newPrefix: string,
    files: Array<{ path: string; content: string }>,
  ): Promise<void> {
    await this.deletePathPrefix(oldPrefix);
    for (const file of files) {
      await this.upsertFile(file.path, file.content);
    }
  }

  async status(folder?: string): Promise<IndexerStatus> {
    let total = 0;
    if (folder) {
      const id = filesystemPath.identity(filesystemPath.absolute(folder));
      total = this.folders.get(id)?.docs.size ?? 0;
    } else {
      for (const bucket of this.folders.values()) total += bucket.docs.size;
    }
    return {
      total,
      indexed: total,
      pendingCount: 0,
      pending: [],
      orphanedCount: 0,
      orphaned: [],
      upToDate: true,
      indexReady: true,
    };
  }

  async listDocuments(folder?: string): Promise<string[]> {
    if (folder) {
      const id = filesystemPath.identity(filesystemPath.absolute(folder));
      const bucket = this.folders.get(id);
      return bucket ? [...bucket.docs.values()].map((doc) => doc.abs) : [];
    }
    const all: string[] = [];
    for (const bucket of this.folders.values()) {
      for (const doc of bucket.docs.values()) all.push(doc.abs);
    }
    return all;
  }

  async closeStore(): Promise<void> {
    // No external store to release.
  }

  async close(): Promise<void> {
    // No daemon process to stop.
  }
}
