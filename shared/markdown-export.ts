import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";

export interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  url?: string;
  identifier?: string;
  alt?: string | null;
  align?: Array<"left" | "right" | "center" | null> | null;
}

export function parseMarkdown(markdown: string): MarkdownNode {
  const root = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as MarkdownNode;

  const stack = [{ node: root, depth: 0 }];
  let count = 0;

  while (stack.length) {
    const item = stack.pop()!;

    if (++count > 40_000 || item.depth > 64) {
      throw new Error("Markdown is too complex to export.");
    }

    for (const child of children(item.node)) {
      stack.push({
        node: child,
        depth: item.depth + 1,
      });
    }
  }

  return root;
}

export function children(node: MarkdownNode): MarkdownNode[] {
  return node.children ?? [];
}

export function definitions(root: MarkdownNode): Map<string, string> {
  const result = new Map<string, string>();

  function visit(node: MarkdownNode) {
    if (
      node.type === "definition" &&
      node.identifier &&
      node.url &&
      !result.has(node.identifier)
    ) {
      result.set(node.identifier, node.url);
    }

    children(node).forEach(visit);
  }

  visit(root);
  return result;
}

export function nodeUrl(
  node: MarkdownNode,
  refs: ReadonlyMap<string, string>,
): string {
  return node.url ?? refs.get(node.identifier ?? "") ?? "";
}

export function imageUrls(root: MarkdownNode): string[] {
  const refs = definitions(root);
  const urls = new Set<string>();

  function visit(node: MarkdownNode) {
    if (node.type === "image" || node.type === "imageReference") {
      urls.add(nodeUrl(node, refs));
    }

    children(node).forEach(visit);
  }

  visit(root);
  return [...urls];
}

export function safeLink(raw: string): string | null {
  try {
    const url = new URL(raw);

    return ["https:", "http:", "mailto:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
