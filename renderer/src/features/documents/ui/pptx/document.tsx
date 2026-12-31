/**
 * Structured PPTX slide reader: presents each slide's title, prose, lists,
 * tables, embedded raster images, and speaker notes with outline navigation,
 * in-document Find, and Ask Agent support.
 */
import { ImageOff, MessageSquare, Presentation } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';

import { Button } from '@/components/ui/button';
import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import {
  documentFailure,
  PPTX_PREVIEW_MESSAGES,
} from '@/features/documents/application/failure-messages';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { PptxPreviewPort } from '@/features/documents/application/ports';
import { pptxPreviewQuery } from '@/features/documents/application/queries';
import type { DocumentHeading } from '@/features/documents/domain/outline';
import type {
  PptxPresentation,
  PptxPreview,
  PptxSlide,
} from '@/features/documents/domain/pptx-preview';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { FilePlaceholder } from '@/features/documents/ui/file-placeholder';
import {
  FilePreviewContent,
  FilePreviewFallback,
  type FilePreviewDocumentProps,
  useFilePreview,
} from '@/features/documents/ui/file-preview-fallback';
import { SelectionAskPopover } from '@/features/documents/ui/selection-ask-popover';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import type { PassageLocation } from '@/shared/domain/passage';
import { NoticeStrip } from '@/shared/ui/notice';

import { createPptxFindController } from './find-controller';

function elementOfNode(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function acceptPptxRange(range: Range): boolean {
  return (
    !elementOfNode(range.startContainer)?.closest('[data-pptx-chrome="true"]') &&
    !elementOfNode(range.endContainer)?.closest('[data-pptx-chrome="true"]')
  );
}

function extractPptxLocation(range: Range): PassageLocation | undefined {
  const section = elementOfNode(range.startContainer)?.closest<HTMLElement>('[data-slide-number]');
  const slide = Number(section?.dataset.slideNumber);
  return Number.isSafeInteger(slide) && slide >= 1 ? { slide } : undefined;
}

export type PptxDocumentProps = FilePreviewDocumentProps<PptxPreviewPort>;

function escapeTableCell(cell: string): string {
  return cell.replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ').trim();
}

function keyedList<T>(
  items: readonly T[],
  label: (item: T) => string,
): Array<{ key: string; value: T }> {
  const counts = new Map<string, number>();
  return items.map((value) => {
    const base = label(value);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return { key: seen === 0 ? base : `${base}#${seen}`, value };
  });
}

function slideMarkdown(slide: PptxSlide): string {
  const parts: string[] = [
    slide.title ? `## Slide ${slide.number}: ${slide.title}` : `## Slide ${slide.number}`,
  ];
  for (const block of slide.blocks) {
    if (block.kind === 'paragraph') {
      const indent = block.level ? '  '.repeat(block.level) : '';
      parts.push(block.bullet ? `${indent}- ${block.text}` : `${indent}${block.text}`);
    } else if (block.rows.length > 0) {
      const header = block.rows[0] ?? [];
      const lines = [
        `| ${header.map(escapeTableCell).join(' | ')} |`,
        `| ${header.map(() => '---').join(' | ')} |`,
        ...block.rows.slice(1).map((row) => `| ${row.map(escapeTableCell).join(' | ')} |`),
      ];
      parts.push(lines.join('\n'));
    }
  }
  if (slide.notes) {
    parts.push(`### Speaker Notes\n\n${slide.notes}`);
  }
  return parts.join('\n\n');
}

function previewFailureCopy(preview: Exclude<PptxPreview, { kind: 'pptx' }>): {
  title: string;
  description: string;
} {
  switch (preview.kind) {
    case 'invalid-pptx':
      return {
        title: 'Presentation cannot be previewed',
        description:
          preview.message ??
          'The presentation may be damaged or password-protected. Open it in a presentation app.',
      };
    case 'too-large':
      return {
        title: 'Presentation is too large to open',
        description: 'StashBase previews PowerPoint decks up to 256 MiB.',
      };
    case 'unreadable':
      return {
        title: 'File cannot be read',
        description: 'Check the file permissions or inspect it in the system file manager.',
      };
    case 'cloud-placeholder':
      return {
        title: 'File is not downloaded',
        description: 'Download this cloud file in the system file manager, then try again.',
      };
    case 'symlink':
      return {
        title: 'Symbolic link cannot be opened',
        description: 'StashBase shows symbolic links but does not follow them.',
      };
    case 'special':
      return {
        title: 'Filesystem entry cannot be opened',
        description: 'This filesystem entry is not a regular file.',
      };
  }
}

function SlideDeckView({
  active,
  api,
  name,
  navigation,
  onAskAgent,
  onReveal,
  presentation,
  revealLabel,
  revealPending,
  runtime,
  version,
}: {
  active: boolean;
  api: PptxPreviewPort;
  name: string;
  navigation: DocumentNavigationRuntime;
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  onReveal(): void;
  presentation: PptxPresentation;
  revealLabel: string;
  revealPending: boolean;
  runtime: DocumentRuntime;
  version: string;
}) {
  const shape = useShape();
  const viewerRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [articleElement, setArticleElement] = useState<HTMLElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  articleRef.current = articleElement;
  const ownerRef = useRef(Symbol(runtime.scope.id));
  const pendingAnchor = useStore(navigation.store, (state) =>
    state.pendingAnchor?.tabId === runtime.scope.id ? state.pendingAnchor.id : null,
  );

  const headings = useMemo<DocumentHeading[]>(
    () =>
      presentation.slides.map((slide, position) => ({
        id: `slide-${slide.number}`,
        level: 1,
        position,
        text: slide.title ? `Slide ${slide.number} · ${slide.title}` : `Slide ${slide.number}`,
      })),
    [presentation.slides],
  );

  useEffect(() => {
    const article = articleElement;
    const scroller = scrollerRef.current;
    if (!active || !article || !scroller) return;
    const find = createPptxFindController(article, scroller);
    const releaseFind = navigation.claimFind(runtime.scope.id, ownerRef.current, find);
    const releaseOutline = navigation.claimOutline(runtime.scope.id, ownerRef.current);
    navigation.publishOutline(
      runtime.scope.id,
      ownerRef.current,
      { activeId: headings[0]?.id ?? null, headings },
      (heading) => {
        article.querySelector<HTMLElement>(`#${CSS.escape(heading.id)}`)?.scrollIntoView({
          block: 'start',
        });
      },
    );
    return () => {
      releaseFind();
      releaseOutline();
      find.dispose();
    };
  }, [active, articleElement, headings, navigation, runtime.scope.id]);

  useEffect(() => {
    if (!active || !pendingAnchor) return;
    const target = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(pendingAnchor)}`);
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    navigation.consumeAnchor(runtime.scope.id, pendingAnchor);
  }, [active, navigation, pendingAnchor, runtime.scope.id]);

  const askAboutSlide = (slide: PptxSlide) => {
    if (!onAskAgent) return;
    const selection = articleRef.current?.ownerDocument.getSelection();
    const range =
      selection && !selection.isCollapsed && selection.rangeCount > 0
        ? selection.getRangeAt(0)
        : null;
    const selectedSlide = range ? extractPptxLocation(range)?.slide : undefined;
    const selectionText =
      selectedSlide === slide.number && range && acceptPptxRange(range)
        ? selection?.toString().trim()
        : undefined;
    const markdown = selectionText || slideMarkdown(slide);
    onAskAgent({
      location: { slide: slide.number },
      markdown,
      source: runtime.scope.source,
    });
  };

  if (presentation.slides.length === 0) {
    return (
      <FilePlaceholder
        description="This PowerPoint presentation contains no slides."
        role="status"
        title="Empty presentation"
      >
        <Button
          className="mt-4"
          loading={revealPending}
          onClick={onReveal}
          size="compact"
          variant="tertiary"
        >
          {revealLabel}
        </Button>
      </FilePlaceholder>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-background" ref={viewerRef}>
      <SelectionAskPopover
        acceptRange={acceptPptxRange}
        container={articleElement}
        extractLocation={extractPptxLocation}
        onAskAgent={onAskAgent}
        scrollerRef={scrollerRef}
        source={runtime.scope.source}
        viewerRef={viewerRef}
      />
      {presentation.truncated && (
        <NoticeStrip>
          Showing the first {presentation.slides.length} of {presentation.slideCount} slides.
        </NoticeStrip>
      )}
      <div
        className="flex items-center justify-between gap-3 border-b border-border/60 px-6 py-2 text-caption text-muted-foreground"
        data-pptx-chrome="true"
      >
        <span className="inline-flex items-center gap-1.5">
          <Presentation aria-hidden="true" className="size-3.5" strokeWidth={1.6} />
          <span>
            {presentation.slideCount} {presentation.slideCount === 1 ? 'slide' : 'slides'}
          </span>
        </span>
        <Button loading={revealPending} onClick={onReveal} size="compact" variant="ghost">
          {revealLabel}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6" ref={scrollerRef}>
        <article
          aria-label={`${name} presentation slides`}
          className="mx-auto flex max-w-3xl flex-col gap-5 pb-12"
          ref={setArticleElement}
        >
          {presentation.slides.map((slide) => (
            <section
              aria-label={
                slide.title ? `Slide ${slide.number}: ${slide.title}` : `Slide ${slide.number}`
              }
              className={cn(shape.container, 'border border-border bg-card shadow-2xs')}
              data-slide-number={slide.number}
              id={`slide-${slide.number}`}
              key={slide.number}
            >
              <header
                className="flex items-center justify-between gap-3 border-b border-border/60 px-5 py-2.5"
                data-pptx-chrome="true"
              >
                <span className="font-mono text-caption text-muted-foreground">
                  Slide {slide.number} / {presentation.slideCount}
                </span>
                {onAskAgent && (
                  <Button
                    aria-label={`Ask agent about slide ${slide.number}`}
                    onClick={() => askAboutSlide(slide)}
                    size="compact"
                    variant="ghost"
                  >
                    <MessageSquare aria-hidden="true" className="mr-1 size-3.5" strokeWidth={1.6} />
                    Ask agent
                  </Button>
                )}
              </header>

              <div className="space-y-3 px-5 py-4">
                {slide.title && (
                  <h2 className="text-lg leading-snug font-semibold text-foreground">
                    {slide.title}
                  </h2>
                )}

                {slide.blocks.length === 0 && slide.images.length === 0 && !slide.title && (
                  <p className="text-sm text-muted-foreground italic" data-pptx-chrome="true">
                    No text content on this slide.
                  </p>
                )}

                {keyedList(slide.blocks, (block) =>
                  block.kind === 'paragraph'
                    ? `p:${block.level ?? 0}:${block.bullet ? 'b' : 'n'}:${block.text.slice(0, 48)}`
                    : `t:${block.rows.length}:${(block.rows[0] ?? []).join('|').slice(0, 48)}`,
                ).map(({ key: blockKey, value: block }) => {
                  if (block.kind === 'paragraph') {
                    const indent = (block.level ?? 0) * 16;
                    return (
                      <p
                        className="text-sm leading-relaxed whitespace-pre-wrap text-foreground"
                        key={blockKey}
                        style={indent > 0 ? { paddingLeft: `${indent}px` } : undefined}
                      >
                        {block.bullet ? (
                          <>
                            <span
                              aria-hidden="true"
                              className="mr-2 text-muted-foreground select-none"
                              data-pptx-chrome="true"
                            >
                              •
                            </span>
                            {block.text}
                          </>
                        ) : (
                          block.text
                        )}
                      </p>
                    );
                  }
                  const [header, ...bodyRows] = block.rows;
                  if (!header) return null;
                  const headerCells = keyedList(header, (cell) => `h:${cell}`);
                  const keyedRows = keyedList(bodyRows, (row) => `r:${row.join('\u001f')}`);
                  return (
                    <div
                      className={cn(shape.chip, 'overflow-x-auto border border-border/70')}
                      key={blockKey}
                    >
                      <table className="w-full border-collapse text-left text-sm">
                        <thead className="bg-muted/50">
                          <tr>
                            {headerCells.map(({ key: cellKey, value: cell }) => (
                              <th
                                className="border-b border-border/70 px-3 py-1.5 font-medium text-foreground"
                                key={cellKey}
                              >
                                {cell}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        {keyedRows.length > 0 && (
                          <tbody>
                            {keyedRows.map(({ key: rowKey, value: row }) => (
                              <tr className="border-t border-border/50" key={rowKey}>
                                {keyedList(row, (cell) => `c:${cell}`).map(
                                  ({ key: cellKey, value: cell }) => (
                                    <td
                                      className="px-3 py-1.5 align-top text-foreground"
                                      key={cellKey}
                                    >
                                      {cell}
                                    </td>
                                  ),
                                )}
                              </tr>
                            ))}
                          </tbody>
                        )}
                      </table>
                    </div>
                  );
                })}

                {slide.images.length > 0 && (
                  <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                    {slide.images.map((image) =>
                      image.supported ? (
                        <figure
                          className={cn(
                            shape.chip,
                            'overflow-hidden border border-border/70 bg-muted/20 p-2',
                          )}
                          key={image.id}
                        >
                          <img
                            alt={image.alt ?? image.name}
                            className="max-h-72 w-full rounded object-contain"
                            loading="lazy"
                            src={api.mediaUrl(runtime.scope.source, image.id, version)}
                          />
                          {image.alt && (
                            <figcaption className="mt-1.5 text-caption text-muted-foreground">
                              {image.alt}
                            </figcaption>
                          )}
                        </figure>
                      ) : (
                        <div
                          className={cn(
                            shape.chip,
                            'flex items-center gap-2 border border-dashed border-border px-3 py-2 text-caption text-muted-foreground',
                          )}
                          data-pptx-chrome="true"
                          key={image.id}
                        >
                          <ImageOff aria-hidden="true" className="size-3.5 shrink-0" />
                          <span className="truncate">Unsupported graphic ({image.name})</span>
                        </div>
                      ),
                    )}
                  </div>
                )}
              </div>

              {slide.notes && (
                <aside className="border-t border-border/60 bg-muted/30 px-5 py-3">
                  <div
                    className="mb-1 text-caption font-medium text-muted-foreground"
                    data-pptx-chrome="true"
                  >
                    Speaker notes
                  </div>
                  <p className="text-caption leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {slide.notes}
                  </p>
                </aside>
              )}
            </section>
          ))}
        </article>
      </div>
    </div>
  );
}

export function PptxDocument({
  active,
  api,
  navigation,
  onAskAgent,
  onReveal,
  revealLabel,
  runtime,
  status,
}: PptxDocumentProps) {
  const { name, preview, retry, reveal } = useFilePreview(pptxPreviewQuery(api, runtime.scope), {
    active,
    runtime,
    onReveal,
  });

  if (preview.isPending) return <>{status({ name })}</>;

  if (!preview.data) {
    return (
      <FilePreviewFallback
        description={
          documentFailure<'missing'>(preview.error, 'PptxPreviewError', PPTX_PREVIEW_MESSAGES)
            .message
        }
        title={`Could not open ${name}`}
        reveal={reveal}
        revealLabel={revealLabel}
        onRetry={retry}
      />
    );
  }

  const content =
    preview.data.kind === 'pptx' ? (
      <SlideDeckView
        active={active}
        api={api}
        key={preview.data.version}
        name={name}
        navigation={navigation}
        onAskAgent={onAskAgent}
        onReveal={() => void reveal.reveal()}
        presentation={preview.data.presentation}
        revealLabel={revealLabel}
        revealPending={reveal.pending}
        runtime={runtime}
        version={preview.data.version}
      />
    ) : (
      <FilePreviewFallback
        {...previewFailureCopy(preview.data)}
        file={preview.data}
        reveal={reveal}
        revealLabel={revealLabel}
      />
    );
  return (
    <FilePreviewContent refreshFailed={preview.isError} onRetry={retry}>
      {content}
    </FilePreviewContent>
  );
}
