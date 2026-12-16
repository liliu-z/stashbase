/** Render Agent Markdown with source citations, math, and independently copyable blocks. */
import { createContext, memo, useContext, useMemo, type ComponentProps } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';

import 'katex/dist/katex.min.css';
import { parseCitationHref } from '@/features/agent/domain/citation';
import { useTouchPrimary } from '@/lib/use-touch-primary';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';
import { remarkMathSyntax } from '@/shared/runtime/markdown-math';
import { MARKDOWN_PROSE_CLASS } from '@/shared/ui/markdown-prose';
import { MermaidDiagram } from '@/shared/ui/mermaid-diagram';

import { CopyAction } from './copy-action';
import { remarkFileCitations } from './markdown-citations';
import { copyRenderedMathSource, preserveMarkdownSource } from './markdown-copy';

function isHttpUrl(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

interface SyntaxNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: SyntaxNode[];
}

function textOf(node: SyntaxNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

function isMermaidBlock(node: SyntaxNode | undefined): boolean {
  const code = node?.children?.[0];
  const classNames = code?.properties?.className;
  return Array.isArray(classNames) && classNames.includes('language-mermaid');
}

/** A fenced block, such as a drafted post the reader will paste elsewhere,
 *  carries its own Copy so it leaves without the reply's surrounding words. */
function CodeBlock({
  children,
  className,
  node,
  ...props
}: ComponentProps<'pre'> & { node?: SyntaxNode | undefined }) {
  const isTouch = useTouchPrimary();
  const source = textOf(node).replace(/\n$/u, '');
  const rawPre = (
    <pre {...props} className={cn('group/code', className)}>
      {/* Floated ahead of the text, so wrapped lines run beside and below it,
       *  never behind it. Its glyph sits on the text's right edge. */}
      <span
        className={cn(
          'float-right -mr-[3px] ml-2 flex',
          !isTouch &&
            'pointer-events-none opacity-0 transition-opacity duration-base group-hover/code:pointer-events-auto group-hover/code:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
        )}
      >
        <CopyAction
          label="Copy block"
          // The fence's closing line break belongs to the Markdown, not the text.
          text={source}
        />
      </span>
      {children}
    </pre>
  );

  if (isMermaidBlock(node)) {
    const markdownDataProps = Object.fromEntries(
      Object.entries(props).filter(([key]) => key.startsWith('data-markdown-')),
    );
    return (
      <MermaidDiagram
        actions={<CopyAction label="Copy block" text={source} />}
        fallback={rawPre}
        source={source}
        {...markdownDataProps}
      />
    );
  }

  return rawPre;
}

interface MarkdownLinks {
  onOpenExternal?: ((href: string) => void) | undefined;
  onOpenSource?: ((source: SourceReference, phrase: string | null) => void) | undefined;
  sourceFor?: ((path: string) => SourceReference | null) | undefined;
}

const MarkdownLinksContext = createContext<MarkdownLinks>({});

function MarkdownLink({ href = '', children, ...props }: ComponentProps<'a'>) {
  const { onOpenExternal, onOpenSource, sourceFor } = useContext(MarkdownLinksContext);
  if (href.startsWith('#')) {
    return (
      <a {...props} href={href}>
        {children}
      </a>
    );
  }
  if (isHttpUrl(href)) {
    return (
      <a
        {...props}
        href={href}
        onClick={
          onOpenExternal
            ? (event) => {
                event.preventDefault();
                onOpenExternal(href);
              }
            : undefined
        }
        rel="noreferrer"
        target="_blank"
      >
        {children}
      </a>
    );
  }
  const citation = parseCitationHref(href);
  const path = citation?.path ?? '';
  const source =
    path && !/^[a-z][a-z0-9+.-]*:/iu.test(path) && !path.startsWith('//')
      ? (sourceFor?.(path) ?? null)
      : null;
  if (!source || !onOpenSource) return <span>{children}</span>;
  const phrase = citation?.phrase ?? null;
  return (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        event.preventDefault();
        // Release focus from the chat transcript so document shortcuts like
        // Cmd/Ctrl+F apply to the document this citation just opened.
        event.currentTarget.blur();
        onOpenSource(source, phrase);
      }}
      title={phrase ? `${path}: \u201c${phrase}\u201d` : props.title}
    >
      {children}
    </a>
  );
}

function HiddenMarkdownImage() {
  return null;
}

const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownLink,
  img: HiddenMarkdownImage,
  pre: CodeBlock,
};

const REMARK_PLUGINS: NonNullable<Options['remarkPlugins']> = [
  remarkGfm,
  remarkMathSyntax,
  remarkFileCitations,
];

const REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [
  preserveMarkdownSource,
  [rehypeKatex, { trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 20 }],
];

export const AgentMarkdown = memo(function AgentMarkdown({
  markdown,
  onOpenExternal,
  onOpenSource,
  sourceFor,
}: MarkdownLinks & {
  markdown: string;
}) {
  const links = useMemo(
    () => ({ onOpenExternal, onOpenSource, sourceFor }),
    [onOpenExternal, onOpenSource, sourceFor],
  );
  return (
    <div
      className={MARKDOWN_PROSE_CLASS}
      onCopy={(event) => copyRenderedMathSource(event, markdown)}
    >
      <MarkdownLinksContext value={links}>
        <ReactMarkdown
          components={MARKDOWN_COMPONENTS}
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
        >
          {markdown}
        </ReactMarkdown>
      </MarkdownLinksContext>
    </div>
  );
});
