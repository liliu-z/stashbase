/**
 * Prepares one Markdown export at the renderer boundary.
 *
 * The adapter removes authoring-only frontmatter, snapshots project-local
 * images through the folder-scoped asset port, and sends one bounded,
 * self-contained request to Electron. No destination or filesystem authority
 * crosses back into the renderer.
 */
import { imageUrls, parseMarkdown } from '@/contracts/markdown-export';
import type {
  DocumentAssetPort,
  DocumentExportFailureKind,
  DocumentExportPort,
} from '@/features/documents/application/ports';
import { resolveDocumentLink } from '@/features/documents/domain/link-target';
import { splitLeadingYamlFrontmatter } from '@/features/documents/domain/markdown';
import type { DocumentExportBridge } from '@/platform/electron/document-export';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_MARKDOWN_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  documentExportResultSchema,
  type DocumentExportRequest,
} from '@/protocols/electron/document-export';
import { FeatureError } from '@/shared/domain/feature-error';

type PreparationFailureKind = Extract<
  DocumentExportFailureKind,
  'image-invalid' | 'image-missing' | 'image-too-large'
>;

class DocumentExportPreparationError extends FeatureError<PreparationFailureKind> {
  constructor(readonly preparationKind: PreparationFailureKind) {
    super('DocumentExportPreparationError', preparationKind, preparationKind);
  }
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.ok || !response.body) {
    throw new DocumentExportPreparationError('image-missing');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];

  let size = 0;

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;

      size += chunk.value.length;

      if (size > limit) {
        throw new DocumentExportPreparationError('image-too-large');
      }

      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  return bytes;
}

function base64(bytes: Uint8Array): string {
  const parts: string[] = [];

  for (let i = 0; i < bytes.length; i += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }

  return btoa(parts.join(''));
}

export function createDocumentExportAdapter(
  bridge: DocumentExportBridge,
  assetApi: DocumentAssetPort,
): DocumentExportPort {
  return {
    async export(input, signal) {
      try {
        const markdown = splitLeadingYamlFrontmatter(input.markdown).body;

        if (new TextEncoder().encode(markdown).byteLength > MAX_MARKDOWN_BYTES) {
          return {
            status: 'failed',
            kind: 'too-large',
          };
        }

        let urls: string[];
        try {
          urls = imageUrls(parseMarkdown(markdown));
        } catch {
          return { status: 'failed', kind: 'too-complex' };
        }

        if (urls.length > MAX_IMAGES) {
          return {
            status: 'failed',
            kind: 'image-too-large',
          };
        }

        const images: DocumentExportRequest['images'] = [];
        let total = 0;

        for (const url of urls) {
          const target = resolveDocumentLink(url, input.source);

          if (target.kind !== 'source' || !/\.(png|jpe?g)$/iu.test(target.source.path)) {
            return { status: 'failed', kind: 'image-unsupported' };
          }

          const asset = await assetApi.load(target.source, signal);

          const response = await fetch(asset.url, {
            signal,
            redirect: 'error',
          });

          if (response.headers.get('etag') !== JSON.stringify(asset.version)) {
            throw new DocumentExportPreparationError('image-invalid');
          }

          const bytes = await readBounded(
            response,
            Math.min(MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES - total),
          );

          total += bytes.length;

          images.push({
            url,
            base64: base64(bytes),
          });
        }

        if (signal.aborted) {
          return { status: 'cancelled' };
        }

        const result = documentExportResultSchema.safeParse(
          await bridge.export({
            operationId: globalThis.crypto.randomUUID(),
            format: input.format,
            name: input.name,
            markdown,
            images,
          }),
        );

        return result.success
          ? result.data
          : {
              status: 'failed',
              kind: 'unavailable',
            };
      } catch (error) {
        return signal.aborted
          ? { status: 'cancelled' }
          : {
              status: 'failed',
              kind:
                error instanceof DocumentExportPreparationError
                  ? error.preparationKind
                  : 'image-missing',
            };
      }
    },
  };
}
