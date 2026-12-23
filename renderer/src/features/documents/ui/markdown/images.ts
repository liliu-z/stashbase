/**
 * Resolve project-relative Markdown image URLs to local `/asset/` URLs for
 * display while keeping `node.attrs.src`, raw HTML `<picture>`/`<img>` blocks,
 * and Markdown serialization completely lossless.
 */
import type { Editor } from '@milkdown/kit/core';
import { htmlAttr, htmlSchema, imageAttr, imageSchema } from '@milkdown/kit/preset/commonmark';
import type { DOMOutputSpec } from '@milkdown/kit/prose/model';

const MARKDOWN_SRC_ATTR = 'data-markdown-src';
const REMOTE_IMAGE_ATTR = 'data-markdown-image';
const REMOTE_ALT_ATTR = 'data-markdown-alt';
const REMOTE_TITLE_ATTR = 'data-markdown-title';
const REMOTE_IMAGE_URL = /^(?:https?:|\/\/)/iu;
const HTML_IMAGE_START = /^<(?:picture|img)(?:[\s/>]|$)/iu;
const PIXEL_DIMENSION = /^\d{1,5}$/u;
const SRCSET_DESCRIPTOR = /^(?:\d+(?:\.\d+)?x|\d+w)$/iu;

export type ResolveMarkdownImageSrc = (rawSrc: string) => string | null;

interface ParsedHtmlImageSource {
  readonly media?: string | undefined;
  readonly srcset: string;
}

interface ParsedHtmlImage {
  readonly kind: 'img' | 'picture';
  readonly sources: readonly ParsedHtmlImageSource[];
  readonly src: string;
  readonly alt: string;
  readonly title?: string | undefined;
  readonly width?: string | undefined;
  readonly height?: string | undefined;
}

function safeDimension(value: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return PIXEL_DIMENSION.test(trimmed) ? trimmed : undefined;
}

function readImgElement(element: Element): Omit<ParsedHtmlImage, 'kind' | 'sources'> | null {
  if (element.childNodes.length > 0) return null;
  const src = element.getAttribute('src')?.trim() ?? '';
  if (!src) return null;
  const title = element.getAttribute('title') ?? undefined;
  const width = safeDimension(element.getAttribute('width'));
  const height = safeDimension(element.getAttribute('height'));
  return {
    src,
    alt: element.getAttribute('alt') ?? '',
    ...(title ? { title } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
  };
}

/** Strictly parse standalone `<img>` or `<picture>` (with `<source>` + `<img>`)
 *  markup using an inert document. Any other element or text returns null so
 *  Milkdown keeps its verbatim text rendering without executing raw HTML. */
function parseHtmlImageMarkup(raw: string): ParsedHtmlImage | null {
  const trimmed = raw.trim();
  if (!HTML_IMAGE_START.test(trimmed)) return null;
  if (typeof globalThis.DOMParser !== 'function') return null;

  const doc = new globalThis.DOMParser().parseFromString(trimmed, 'text/html');
  if (doc.head.childNodes.length > 0) return null;

  let root: Element | null = null;
  for (const child of Array.from(doc.body.childNodes)) {
    if (child.nodeType === 3) {
      if ((child.textContent ?? '').trim().length > 0) return null;
      continue;
    }
    if (child.nodeType !== 1 || root !== null) return null;
    root = child as Element;
  }
  if (!root) return null;

  if (root.tagName === 'IMG') {
    const img = readImgElement(root);
    return img ? { kind: 'img', sources: [], ...img } : null;
  }
  if (root.tagName !== 'PICTURE') return null;

  const sources: ParsedHtmlImageSource[] = [];
  let img: Omit<ParsedHtmlImage, 'kind' | 'sources'> | null = null;
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      if ((child.textContent ?? '').trim().length > 0) return null;
      continue;
    }
    if (child.nodeType !== 1) return null;
    const element = child as Element;
    if (element.tagName === 'SOURCE') {
      if (element.childNodes.length > 0) return null;
      const srcset = element.getAttribute('srcset')?.trim() ?? '';
      if (!srcset) continue;
      const media = element.getAttribute('media')?.trim() || undefined;
      sources.push({ ...(media ? { media } : {}), srcset });
    } else if (element.tagName === 'IMG' && img === null) {
      img = readImgElement(element);
      if (!img) return null;
    } else {
      return null;
    }
  }
  return img ? { kind: 'picture', sources, ...img } : null;
}

function resolveSrcset(rawSrcset: string, resolveImageSrc: ResolveMarkdownImageSrc): string | null {
  const entries = rawSrcset
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return null;

  const resolved: string[] = [];
  for (const entry of entries) {
    const parts = entry.split(/\s+/u);
    if (parts.length > 2) return null;
    const [rawUrl, descriptor] = parts;
    if (!rawUrl) return null;
    if (descriptor && !SRCSET_DESCRIPTOR.test(descriptor)) return null;
    const url = resolveImageSrc(rawUrl);
    if (!url) return null;
    resolved.push(descriptor ? `${url} ${descriptor}` : url);
  }
  return resolved.join(', ');
}

function renderHtmlImage(
  raw: string,
  baseAttrs: Record<string, unknown>,
  resolveImageSrc: ResolveMarkdownImageSrc,
): DOMOutputSpec | null {
  const parsed = parseHtmlImageMarkup(raw);
  if (!parsed) return null;

  if (isRemoteImageUrl(parsed.src)) {
    const label = remoteImageLabel(parsed.alt, parsed.src);
    return [
      'span',
      {
        ...baseAttrs,
        'data-value': raw,
        'data-type': 'html',
        class: 'stashbase-html-image',
      },
      [
        'span',
        {
          class: 'stashbase-remote-image',
          role: 'img',
          'aria-label': label,
          title: parsed.title || parsed.src,
        },
        label,
      ],
    ];
  }

  const resolvedImgSrc = resolveImageSrc(parsed.src);
  if (!resolvedImgSrc) return null;

  const imgAttrs: Record<string, string> = {
    src: resolvedImgSrc,
    alt: parsed.alt,
    ...(parsed.title ? { title: parsed.title } : {}),
    ...(parsed.width ? { width: parsed.width } : {}),
    ...(parsed.height ? { height: parsed.height } : {}),
  };

  let child: DOMOutputSpec;
  if (parsed.kind === 'picture') {
    const sourceSpecs: DOMOutputSpec[] = [];
    for (const source of parsed.sources) {
      const srcset = resolveSrcset(source.srcset, resolveImageSrc);
      if (!srcset) continue;
      sourceSpecs.push([
        'source',
        {
          ...(source.media ? { media: source.media } : {}),
          srcset,
        },
      ]);
    }
    child = ['picture', {}, ...sourceSpecs, ['img', imgAttrs]];
  } else {
    child = ['img', imgAttrs];
  }

  return [
    'span',
    {
      ...baseAttrs,
      'data-value': raw,
      'data-type': 'html',
      class: 'stashbase-html-image',
    },
    child,
  ];
}

function isRemoteImageUrl(raw: string): boolean {
  return REMOTE_IMAGE_URL.test(raw.trim());
}

function remoteImageLabel(alt: string, rawSrc: string): string {
  const trimmedAlt = alt.trim();
  if (trimmedAlt) return trimmedAlt;
  try {
    const trimmedSrc = rawSrc.trim();
    const url = new URL(trimmedSrc.startsWith('//') ? `https:${trimmedSrc}` : trimmedSrc);
    if (url.hostname) return url.hostname;
  } catch {
    // Fall back to a generic label for malformed remote URLs.
  }
  return 'External image';
}

export function localImages(resolveImageSrc: ResolveMarkdownImageSrc) {
  return (editor: Editor): void => {
    editor.config((ctx) => {
      ctx.update(imageSchema.key, (previous) => (schemaCtx) => {
        const base = previous(schemaCtx);
        const mappedParseDOM = base.parseDOM?.map((rule) =>
          rule.tag === 'img[src]'
            ? {
                ...rule,
                getAttrs: (dom: HTMLElement) => {
                  const parsed = rule.getAttrs?.(dom);
                  if (parsed === false || !parsed) {
                    return parsed ?? null;
                  }
                  const originalSrc = dom.getAttribute(MARKDOWN_SRC_ATTR);
                  return originalSrc !== null ? { ...parsed, src: originalSrc } : parsed;
                },
              }
            : rule,
        );
        const parseDOM = [
          {
            tag: `span[${REMOTE_IMAGE_ATTR}="remote"]`,
            getAttrs: (dom: HTMLElement) => ({
              src: dom.getAttribute(MARKDOWN_SRC_ATTR) ?? '',
              alt: dom.getAttribute(REMOTE_ALT_ATTR) ?? '',
              title: dom.getAttribute(REMOTE_TITLE_ATTR) ?? '',
            }),
          },
          ...(mappedParseDOM ?? []),
        ];
        return {
          ...base,
          parseDOM,
          toDOM: (node) => {
            const rawSrc = typeof node.attrs.src === 'string' ? node.attrs.src : '';
            const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
            const title = typeof node.attrs.title === 'string' ? node.attrs.title : '';
            if (isRemoteImageUrl(rawSrc)) {
              const label = remoteImageLabel(alt, rawSrc);
              return [
                'span',
                {
                  ...schemaCtx.get(imageAttr.key)(node),
                  class: 'stashbase-remote-image',
                  [REMOTE_IMAGE_ATTR]: 'remote',
                  [MARKDOWN_SRC_ATTR]: rawSrc,
                  [REMOTE_ALT_ATTR]: alt,
                  ...(title ? { [REMOTE_TITLE_ATTR]: title } : {}),
                  role: 'img',
                  'aria-label': label,
                  title: title || rawSrc,
                },
                label,
              ];
            }
            const resolvedSrc = resolveImageSrc(rawSrc);
            return [
              'img',
              {
                ...schemaCtx.get(imageAttr.key)(node),
                ...node.attrs,
                ...(resolvedSrc ? { src: resolvedSrc, [MARKDOWN_SRC_ATTR]: rawSrc } : {}),
              },
            ];
          },
        };
      });

      ctx.update(htmlSchema.key, (previous) => (schemaCtx) => {
        const base = previous(schemaCtx);
        return {
          ...base,
          toDOM: (node) => {
            const raw = typeof node.attrs.value === 'string' ? node.attrs.value : '';
            const rendered = renderHtmlImage(
              raw,
              schemaCtx.get(htmlAttr.key)(node),
              resolveImageSrc,
            );
            if (rendered) return rendered;
            return base.toDOM
              ? base.toDOM(node)
              : ['span', { 'data-type': 'html', 'data-value': raw }, raw];
          },
        };
      });
    });
  };
}
