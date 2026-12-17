import {
  children,
  definitions,
  nodeUrl,
  safeLink,
  type MarkdownNode,
} from "../../shared/markdown-export.ts";

import type { ExportImage } from "./images.ts";

const escape = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export function renderHtml(
  root: MarkdownNode,
  images: ReadonlyMap<string, ExportImage>,
): string {
  const refs = definitions(root);

  function render(node: MarkdownNode): string {
    const inner = () => children(node).map(render).join("");

    switch (node.type) {
      case "root":
        return inner();

      case "definition":
        return "";

      case "text":
      case "html":
        return escape(node.value ?? "");

      case "heading": {
        const tag = `h${Math.max(1, Math.min(6, node.depth ?? 1))}`;

        return `<${tag}>${inner()}</${tag}>`;
      }

      case "paragraph":
        return `<p>${inner()}</p>`;

      case "strong":
        return `<strong>${inner()}</strong>`;

      case "emphasis":
        return `<em>${inner()}</em>`;

      case "delete":
        return `<s>${inner()}</s>`;

      case "inlineCode":
        return `<code>${escape(node.value ?? "")}</code>`;

      case "code":
        return `<pre><code>${escape(node.value ?? "")}</code></pre>`;

      case "break":
        return "<br>";

      case "thematicBreak":
        return "<hr>";

      case "blockquote":
        return `<blockquote>${inner()}</blockquote>`;

      case "list":
        return node.ordered
          ? `<ol start="${node.start ?? 1}">${inner()}</ol>`
          : `<ul>${inner()}</ul>`;

      case "listItem": {
        const check =
          node.checked == null ? "" : node.checked ? "[x] " : "[ ] ";

        return `<li>${check}${inner()}</li>`;
      }

      case "link":
      case "linkReference": {
        const url = safeLink(nodeUrl(node, refs));

        return url ? `<a href="${escape(url)}">${inner()}</a>` : inner();
      }

      case "image":
      case "imageReference": {
        const image = images.get(nodeUrl(node, refs));

        if (!image) {
          throw new Error("Missing export image.");
        }

        return `<img alt="${escape(node.alt ?? "")}"
          src="data:image/png;base64,${image.data.toString("base64")}">`;
      }

      case "table": {
        const rows = children(node).map(
          (row, index) =>
            `<tr>${children(row)
              .map((cell, column) => {
                const tag = index === 0 ? "th" : "td";
                const align = node.align?.[column] ?? "left";

                return `<${tag} style="text-align:${align}">
                ${children(cell).map(render).join("")}
              </${tag}>`;
              })
              .join("")}</tr>`,
        );

        return `<table>
          <thead>${rows[0] ?? ""}</thead>
          <tbody>${rows.slice(1).join("")}</tbody>
        </table>`;
      }

      default:
        return inner() || escape(node.value ?? "");
    }
  }

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">

<meta http-equiv="Content-Security-Policy"
content="default-src 'none';
img-src data:;
style-src 'unsafe-inline';
base-uri 'none';
form-action 'none'">

<style>
  @page {
    size: A4;
    margin: 25mm;
  }

  body {
    font: 11pt/1.4 Arial, sans-serif;
    color: #222;
    overflow-wrap: anywhere;
  }

  h1,h2,h3,h4,h5,h6 {
    break-after: avoid;
    line-height: 1.2;
  }

  p {
    orphans: 2;
    widows: 2;
  }

  a {
    color: #155a86;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }

  th,td {
    border: 1px solid #c4c8cc;
    padding: 6pt;
    vertical-align: top;
  }

  th {
    background: #eef1f4;
  }

  thead {
    display: table-header-group;
  }

  tr {
    break-inside: avoid;
  }

  img {
    max-width: 100%;
    max-height: 230mm;
    object-fit: contain;
    height: auto;
    break-inside: avoid;
  }

  code {
    font-family: monospace;
  }

  pre {
    background: #f2f4f6;
    padding: 8pt;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  blockquote {
    margin-left: 0;
    padding-left: 12pt;
    border-left: 3px solid #aeb7c0;
    break-inside: avoid-page;
  }

  li p {
    margin: 3pt 0;
  }
</style>
</head>

<body>${render(root)}</body>
</html>`;
}
