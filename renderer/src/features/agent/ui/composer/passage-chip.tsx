import { TextQuote } from 'lucide-react';
import type { ReactNode } from 'react';

import { Tooltip } from '@/components/ui/tooltip';
import {
  contextItemName,
  passageExcerpt,
  passageLocatable,
  passageQuoteFormat,
  type AgentContextItem,
} from '@/features/agent/domain/context';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { formatPassageLocationBadge, type PassageLocation } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';

import { CHIP_FRAME, ChipCloseButton } from './chip';

function locatePhraseForPassage(quote: string): string {
  const firstLine =
    quote
      .split(/\r?\n/u)
      .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>|\[[ xX]\])\s+/u, '').trim())
      .find(Boolean) ?? quote.trim();
  return firstLine.replace(/\s+/gu, ' ').slice(0, 160);
}

/** A selected passage: the source chip's frame with a quote glyph, the file
 *  name, optional page/slide/section locator, and the passage's first words;
 *  the whole quote is its tooltip. In a draft it carries its own remove. */
export function PassageChip({
  item,
  onOpenSource,
  onRemove,
  reason,
  status,
}: {
  item: Extract<AgentContextItem, { kind: 'passage' }>;
  reason?: string | null | undefined;
  status?: ReactNode;
  onOpenSource?:
    | ((
        source: SourceReference,
        phrase: string | null,
        quoteFormat?: 'markdown',
        location?: PassageLocation,
      ) => void)
    | undefined;
  onRemove?: (() => void) | undefined;
}) {
  const shape = useShape();
  const name = contextItemName(item);
  const locatable = passageLocatable(item.source);
  const quoteFormat = passageQuoteFormat(item.source);
  const locationBadge = formatPassageLocationBadge(item.location);
  const excerpt = passageExcerpt(item.quote);
  const content = (
    <>
      <TextQuote aria-hidden="true" className="shrink-0 text-muted-foreground" size={14} />
      <span className="max-w-32 shrink-0 truncate text-foreground">{name}</span>
      {locationBadge && (
        <span className="max-w-24 shrink-0 truncate rounded bg-muted px-1 py-0.5 text-ui-10 leading-none text-muted-foreground">
          {locationBadge}
        </span>
      )}
      <span className="min-w-0 truncate text-muted-foreground">{excerpt}</span>
      {status}
    </>
  );
  const locationInLabel = locationBadge ? ` (${locationBadge})` : '';
  const tooltipHeader = locationBadge ? `${item.source.path} · ${locationBadge}` : item.source.path;
  return (
    <div
      className={cn(
        CHIP_FRAME,
        locationBadge ? 'max-w-80' : 'max-w-72',
        onRemove ? 'pr-0' : 'pr-2.5',
        shape.bg,
      )}
      title={reason ?? `${tooltipHeader}\n\n${item.quote}`}
    >
      {onOpenSource ? (
        <button
          aria-label={`${locatable ? 'Locate passage in' : 'Open'} ${name}${locationInLabel}: ${excerpt}`}
          className={cn(
            'inline-flex h-full min-w-0 cursor-pointer items-center gap-1.5 pl-2 outline-none',
            shape.bg,
            focusRing(),
          )}
          onClick={() => {
            if (!locatable) {
              onOpenSource(item.source, null);
              return;
            }
            if (quoteFormat === 'markdown') {
              onOpenSource(item.source, item.quote, 'markdown');
              return;
            }
            onOpenSource(item.source, locatePhraseForPassage(item.quote), undefined, item.location);
          }}
          type="button"
        >
          {content}
        </button>
      ) : (
        <span className="inline-flex min-w-0 items-center gap-1.5 pl-2">{content}</span>
      )}
      {onRemove && (
        <Tooltip content="Remove" side="top">
          <ChipCloseButton label={`Remove ${name}`} onClick={onRemove} />
        </Tooltip>
      )}
    </div>
  );
}
