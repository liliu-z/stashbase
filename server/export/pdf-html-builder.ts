/**
 * Self-contained print HTML generator for PDF export via Electron `printToPDF`.
 *
 * - Strict CSP (`default-src 'none'; img-src data:; style-src 'unsafe-inline'`)
 * - Modern readable business typography with CJK fallback matching StashBase
 * - Native Blink MathML rendering via `katex.renderToString(..., { output: 'mathml' })`
 *   (zero external fonts, zero JS in the print window)
 * - Inline task-list checkboxes (no block break between checkbox and item text)
 * - Native PNG/JPEG/GIF/WebP data URIs with EXIF orientation support
 */
import katex from 'katex';

import type { ResolvedExportImage } from './assets.ts';
import {
  nodeChildren,
  resolveNodeUrl,
  safeExternalHref,
  type ExportDocument,
  type ExportMarkdownNode,
} from './markdown-ir.ts';

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function renderMathMl(tex: string, displayMode: boolean): string {
  try {
    const rendered = katex.renderToString(tex, {
      displayMode,
      output: 'mathml',
      throwOnError: false,
      strict: 'ignore',
    });
    return displayMode
      ? `<div class="export-math-block">${rendered}</div>`
      : `<span class="export-math-inline">${rendered}</span>`;
  } catch {
    return displayMode
      ? `<pre><code>${escapeHtml(tex)}</code></pre>`
      : `<code>${escapeHtml(tex)}</code>`;
  }
}

export function renderExportPdfHtml(
  doc: ExportDocument,
  images: ReadonlyMap<string, ResolvedExportImage>,
  fallbackTitle: string,
): string {
  const refs = doc.definitions;

  function render(node: ExportMarkdownNode): string {
    const inner = () => nodeChildren(node).map(render).join('');

    switch (node.type) {
      case 'root':
        return inner();

      case 'definition':
        return '';

      case 'text':
      case 'html':
        return escapeHtml(node.value ?? '');

      case 'heading': {
        const tag = `h${Math.max(1, Math.min(6, node.depth ?? 1))}`;
        return `<${tag}>${inner()}</${tag}>`;
      }

      case 'paragraph':
        return `<p>${inner()}</p>`;

      case 'strong':
        return `<strong>${inner()}</strong>`;

      case 'emphasis':
        return `<em>${inner()}</em>`;

      case 'delete':
        return `<s>${inner()}</s>`;

      case 'inlineCode':
        return `<code>${escapeHtml(node.value ?? '')}</code>`;

      case 'code':
        return `<pre><code>${escapeHtml(node.value ?? '')}</code></pre>`;

      case 'math':
        return renderMathMl(node.value ?? '', node.display === true);

      case 'break':
        return '<br>';

      case 'thematicBreak':
        return '<hr>';

      case 'blockquote':
        return `<blockquote>${inner()}</blockquote>`;

      case 'list':
        return node.ordered
          ? `<ol start="${node.start ?? 1}">${inner()}</ol>`
          : `<ul>${inner()}</ul>`;

      case 'listItem': {
        const kids = nodeChildren(node);
        if (node.checked == null) {
          return `<li>${kids.map(render).join('')}</li>`;
        }
        const checkbox = `<span class="task-box">${node.checked ? '☑' : '☐'}</span> `;
        if (kids[0]?.type === 'paragraph') {
          const first = `<p>${checkbox}${nodeChildren(kids[0]).map(render).join('')}</p>`;
          const rest = kids.slice(1).map(render).join('');
          return `<li class="task-item">${first}${rest}</li>`;
        }
        return `<li class="task-item">${checkbox}${kids.map(render).join('')}</li>`;
      }

      case 'link':
      case 'linkReference': {
        const url = safeExternalHref(resolveNodeUrl(node, refs));
        return url ? `<a href="${escapeHtml(url)}">${inner()}</a>` : inner();
      }

      case 'image':
      case 'imageReference': {
        const url = resolveNodeUrl(node, refs);
        const image = images.get(url);
        if (!image) {
          const label = (node.alt ?? '').trim() || url.trim() || 'image';
          return `<span class="image-placeholder">[Image: ${escapeHtml(label)}]</span>`;
        }
        return `<img alt="${escapeHtml(node.alt ?? '')}" src="data:${image.mime};base64,${image.data.toString('base64')}">`;
      }

      case 'table': {
        const rows = nodeChildren(node).map(
          (row, index) =>
            `<tr>${nodeChildren(row)
              .map((cell, column) => {
                const tag = index === 0 ? 'th' : 'td';
                const align = node.align?.[column] ?? 'left';
                return `<${tag} style="text-align:${align}">${nodeChildren(cell).map(render).join('')}</${tag}>`;
              })
              .join('')}</tr>`,
        );
        return `<table><thead>${rows[0] ?? ''}</thead><tbody>${rows.slice(1).join('')}</tbody></table>`;
      }

      default:
        return inner() || escapeHtml(node.value ?? '');
    }
  }

  const title = doc.metadata.title || fallbackTitle;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
  @page {
    size: A4;
    margin: 22mm 20mm 24mm 20mm;
  }

  * {
    box-sizing: border-box;
  }

  body {
    margin: 0;
    font: 10.5pt/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", Arial, sans-serif;
    color: #18181b;
    overflow-wrap: anywhere;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  h1, h2, h3, h4, h5, h6 {
    color: #111827;
    font-weight: 650;
    line-height: 1.25;
    break-after: avoid;
    page-break-after: avoid;
    margin: 1.25em 0 0.45em;
  }

  h1 { font-size: 19pt; margin-top: 0; }
  h2 { font-size: 15pt; border-bottom: 1px solid #e5e7eb; padding-bottom: 4pt; }
  h3 { font-size: 12.5pt; }
  h4 { font-size: 11pt; }
  h5 { font-size: 10.5pt; color: #374151; }
  h6 { font-size: 10pt; color: #4b5563; }

  p {
    margin: 0 0 0.75em;
    orphans: 2;
    widows: 2;
  }

  a {
    color: #1d4ed8;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  ul, ol {
    margin: 0 0 0.8em;
    padding-left: 1.5em;
  }

  li {
    margin: 0.2em 0;
  }

  li > p {
    margin: 0.2em 0;
  }

  li.task-item {
    list-style: none;
    margin-left: -1.2em;
  }

  .task-box {
    color: #3f3f46;
    font-size: 10.5pt;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    margin: 0.85em 0 1em;
    font-size: 9.8pt;
  }

  th, td {
    border: 1px solid #d0d7de;
    padding: 6pt 8pt;
    vertical-align: top;
    overflow-wrap: anywhere;
  }

  th {
    background: #f3f4f6;
    font-weight: 600;
    color: #111827;
  }

  thead {
    display: table-header-group;
  }

  tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  img {
    display: block;
    max-width: 100%;
    max-height: 220mm;
    width: auto;
    height: auto;
    object-fit: contain;
    image-orientation: from-image;
    margin: 0.6em 0;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .image-placeholder {
    color: #6b7280;
    font-style: italic;
  }

  code {
    font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
    font-size: 9.2pt;
    background: #f3f4f6;
    padding: 1pt 3.5pt;
    border-radius: 3pt;
  }

  pre {
    background: #f6f8fa;
    border: 1px solid #e5e7eb;
    border-radius: 4pt;
    padding: 9pt 11pt;
    margin: 0.8em 0 1em;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.45;
  }

  pre code {
    background: transparent;
    padding: 0;
    border-radius: 0;
    font-size: 9pt;
    color: #1f2937;
  }

  blockquote {
    margin: 0.8em 0;
    padding: 2pt 0 2pt 12pt;
    border-left: 3px solid #cbd5e1;
    color: #4b5563;
  }

  blockquote > :last-child {
    margin-bottom: 0;
  }

  hr {
    border: 0;
    border-top: 1px solid #d1d5db;
    margin: 1.2em 0;
  }

  .export-math-block {
    margin: 0.85em 0;
    text-align: center;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .export-math-inline {
    display: inline;
  }
</style>
</head>
<body>${render(doc.root)}</body>
</html>`;
}
