/**
 * Server-owned Markdown export coordinator.
 *
 * Orchestrates Markdown IR parsing, project-confined asset resolution, and
 * DOCX / PDF-HTML generation, plus project-tree/derived invalidation when an
 * exported file lands inside a registered project folder.
 */
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import type { DocumentExportWarning } from '../../shared/protocols/electron/document-export.ts';
import type { ServerDocumentExportRequest } from '../../shared/protocols/http/document-export.ts';
import { clearRecord } from '../conversion-status.ts';
import { deleteDerivedForSource } from '../derived-store.ts';
import { registeredFolderRootsAsync, registeredRootForAbsAsync, runWithFolderRoot } from '../folder.ts';
import { noteTreeChanged } from '../watcher.ts';

import { resolveExportAssets } from './assets.ts';
import { generateExportDocx } from './docx-builder.ts';
import {
  MarkdownExportComplexityError,
  parseExportMarkdown,
} from './markdown-ir.ts';
import { renderExportPdfHtml } from './pdf-html-builder.ts';

export { MarkdownExportComplexityError };

export interface ExportDocxOutput {
  readonly bytes: Buffer;
  readonly warnings: DocumentExportWarning[];
}

export interface ExportPdfHtmlOutput {
  readonly html: string;
  readonly warnings: DocumentExportWarning[];
}

export async function exportMarkdownToDocx(
  request: ServerDocumentExportRequest,
): Promise<ExportDocxOutput> {
  const doc = parseExportMarkdown(request.markdown);
  const { images, warnings } = await resolveExportAssets(doc, {
    format: 'docx',
    folderPath: request.folderPath,
    sourcePath: request.sourcePath,
  });
  const bytes = await generateExportDocx(doc, images);
  return { bytes, warnings };
}

export async function exportMarkdownToPdfHtml(
  request: ServerDocumentExportRequest,
): Promise<ExportPdfHtmlOutput> {
  const doc = parseExportMarkdown(request.markdown);
  const { images, warnings } = await resolveExportAssets(doc, {
    format: 'pdf',
    folderPath: request.folderPath,
    sourcePath: request.sourcePath,
  });
  const fallbackTitle = request.name.replace(/\.(md|markdown)$/iu, '') || 'Document';
  const html = renderExportPdfHtml(doc, images, fallbackTitle);
  return { html, warnings };
}

/** If an exported `.docx`/`.pdf` was written inside any registered project,
 *  clear any stale derived extraction state for that path and bump the
 *  visible file-tree version so Files and Search stay immediately consistent. */
export async function notifyExportPublished(targetPath: string): Promise<{ matchedProject: boolean }> {
  if (!path.isAbsolute(targetPath)) return { matchedProject: false };
  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(targetPath);
  } catch {
    return { matchedProject: false };
  }

  let root = await registeredRootForAbsAsync(targetPath);
  let canonicalRoot: string | null = null;
  if (root) {
    try {
      canonicalRoot = await realpath(root);
    } catch {
      canonicalRoot = root;
    }
  } else {
    // Handle symlinked project roots (e.g. macOS `/var` -> `/private/var`) by matching realpaths.
    for (const candidate of await registeredFolderRootsAsync()) {
      let candidateReal: string;
      try {
        candidateReal = await realpath(candidate);
      } catch {
        continue;
      }
      const relCheck = path.relative(candidateReal, resolvedTarget);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
      if (!canonicalRoot || candidateReal.length > canonicalRoot.length) {
        root = candidate;
        canonicalRoot = candidateReal;
      }
    }
  }

  if (!root || !canonicalRoot) return { matchedProject: false };

  const rel = path.relative(canonicalRoot, resolvedTarget).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { matchedProject: false };

  await runWithFolderRoot(root, async () => {
    clearRecord(rel);
    deleteDerivedForSource(rel);
  });
  noteTreeChanged();
  return { matchedProject: true };
}
