/** Shared Mermaid diagram renderer with lazy loading, theme tracking, zoom/pan, and fullscreen preview. */
import { Code2, Expand, Eye, Maximize2, Minus, PenLine, Plus } from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { ChatMessageAction } from '@/components/ui/chat-message';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ViewerToolbar, ViewerToolbarButton } from '@/components/ui/viewer-toolbar';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { useTouchPrimary } from '@/lib/use-touch-primary';
import { cn } from '@/lib/utils';

import { parseSvgNaturalWidth, renderMermaidSvg, useDiagramViewport } from './mermaid-viewport';

const ZOOM_STEP = 1.25;
const STREAM_DEBOUNCE_MS = 150;
let renderSequence = 0;

function subscribeDarkTheme(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function getDarkThemeSnapshot(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false;
}

function useIsDarkTheme(): boolean {
  return useSyncExternalStore(subscribeDarkTheme, getDarkThemeSnapshot, () => false);
}

function scaledContainerStyle(
  fitToView: boolean,
  scale: number,
  naturalWidth: number | null,
): React.CSSProperties | undefined {
  if (fitToView) return undefined;
  if (naturalWidth !== null) {
    return { width: `${Math.round(naturalWidth * scale)}px` };
  }
  return {
    transform: `scale(${scale})`,
    transformOrigin: 'top left',
  };
}

export interface MermaidFullscreenDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  svg: string | null;
  naturalWidth: number | null;
}

/** Fullscreen zoom/pan Mermaid dialog, usable either inline by `MermaidDiagram`
 *  or hoisted outside ProseMirror when `MermaidDiagram` is portaled into an editor. */
export function MermaidFullscreenDialog({
  open,
  onOpenChange,
  svg,
  naturalWidth,
}: MermaidFullscreenDialogProps) {
  const shape = useShape();
  const modal = useDiagramViewport();
  const { fit } = modal;

  useEffect(() => {
    if (open) fit();
  }, [open, fit]);

  return (
    <Dialog modal onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="flex h-[calc(100%-2rem)] max-w-[calc(100%-2rem)] flex-col overflow-hidden p-0"
        initialFocus="panel"
        onKeyDown={(event) => {
          if (event.key === '+' || event.key === '=') modal.zoomBy(ZOOM_STEP);
          else if (event.key === '-') modal.zoomBy(1 / ZOOM_STEP);
          else if (event.key === '0') modal.resetZoom();
          else if (modal.canPan && event.key.startsWith('Arrow')) {
            event.preventDefault();
            const step = 48;
            modal.panBy(
              event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0,
              event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0,
            );
          }
        }}
      >
        <DialogTitle className="sr-only">Mermaid diagram preview</DialogTitle>
        <DialogDescription className="sr-only">
          Use zoom controls or Ctrl+wheel to zoom, and drag or use arrow keys to pan.
        </DialogDescription>
        <ViewerToolbar label="Diagram zoom controls">
          <ViewerToolbarButton label="Zoom out" onClick={() => modal.zoomBy(1 / ZOOM_STEP)}>
            <Minus aria-hidden="true" />
          </ViewerToolbarButton>
          <button
            aria-label="Reset zoom"
            className={focusRing(
              cn(
                'px-1.5 font-sans text-ui-12 leading-6 text-foreground tabular-nums transition-colors outline-none hover:bg-muted',
                shape.item,
              ),
            )}
            onClick={modal.resetZoom}
            title="Reset zoom (100%)"
            type="button"
          >
            {Math.round(modal.scale * 100)}%
          </button>
          <ViewerToolbarButton label="Zoom in" onClick={() => modal.zoomBy(ZOOM_STEP)}>
            <Plus aria-hidden="true" />
          </ViewerToolbarButton>
          <ViewerToolbarButton
            active={modal.fitToView}
            aria-pressed={modal.fitToView}
            label="Fit to view"
            onClick={modal.fit}
          >
            <Maximize2 aria-hidden="true" />
          </ViewerToolbarButton>
        </ViewerToolbar>
        <div
          className={cn(
            'grid min-h-0 flex-1 touch-none place-items-center overflow-auto bg-surface-1 p-6 pt-16',
            modal.canPan ? 'cursor-grab active:cursor-grabbing' : 'cursor-default',
          )}
          data-testid="mermaid-fullscreen-stage"
          ref={modal.setStage}
          {...modal.pointerHandlers}
        >
          {open && svg && (
            <div
              className={cn(
                'mx-auto [&_p]:m-0 [&_svg]:block [&_svg]:h-auto',
                modal.fitToView
                  ? '[&_svg]:mx-auto [&_svg]:max-w-full'
                  : 'max-w-none [&_svg]:w-full [&_svg]:max-w-none!',
              )}
              // Safe: Mermaid renders with `securityLevel: 'strict'` (DOMPurify).
              dangerouslySetInnerHTML={{ __html: svg }}
              style={scaledContainerStyle(modal.fitToView, modal.scale, naturalWidth)}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface MermaidDiagramProps {
  /** Raw Mermaid diagram definition. */
  source: string;
  /** Fallback element (e.g. raw code block) shown while loading or on invalid syntax. */
  fallback: ReactNode;
  /** Optional action buttons (such as Copy) placed alongside the source/diagram toggle. */
  actions?: ReactNode;
  /** When provided (e.g. in editable Documents mode), replaces the read-only source
   *  toggle with an Edit action and triggers on double-clicking the diagram stage. */
  onEditSource?: (() => void) | undefined;
  /** Optional external fullscreen host (e.g. hoisted outside a ProseMirror editor). */
  expanded?: boolean | undefined;
  onExpand?: ((svg: string, naturalWidth: number | null) => void) | undefined;
  className?: string;
  /** Preserves Markdown source-range attributes for transcript selection-copy. */
  [attribute: `data-markdown-${string}`]: unknown;
}

/** Lazily renders a Mermaid diagram as sanitized SVG, falling back quietly to
 *  `fallback` when syntax is incomplete or invalid (e.g. while streaming). */
export function MermaidDiagram({
  source,
  fallback,
  actions,
  onEditSource,
  expanded,
  onExpand,
  className,
  ...rest
}: MermaidDiagramProps) {
  const isDark = useIsDarkTheme();
  const isTouch = useTouchPrimary();
  const shape = useShape();
  const reactId = useId();
  const [svg, setSvg] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const hasRequestedRef = useRef(false);
  const lastThemeRef = useRef(isDark);

  const inline = useDiagramViewport();
  const isExpanded = onExpand ? Boolean(expanded) : fullscreenOpen;

  const naturalWidth = useMemo(() => (svg ? parseSvgNaturalWidth(svg) : null), [svg]);

  const markdownDataProps = Object.fromEntries(
    Object.entries(rest).filter(([key]) => key.startsWith('data-markdown-')),
  );

  const trimmedSource = source.trim();
  if (!trimmedSource && svg !== null) setSvg(null);

  useEffect(() => {
    let cancelled = false;
    if (!trimmedSource) {
      hasRequestedRef.current = false;
      return;
    }

    const immediate = !hasRequestedRef.current || lastThemeRef.current !== isDark;
    hasRequestedRef.current = true;
    lastThemeRef.current = isDark;

    const execute = () => {
      renderSequence += 1;
      const safePrefix = reactId.replace(/[^a-zA-Z0-9_-]/gu, '');
      const elementId = `mermaid-${safePrefix}-${renderSequence}`;

      void renderMermaidSvg(elementId, source, isDark, () => cancelled).then(
        (rendered) => {
          if (!cancelled && rendered) setSvg(rendered);
        },
        () => {
          if (!cancelled) setSvg(null);
        },
      );
    };

    if (immediate) {
      execute();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(execute, STREAM_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, trimmedSource, isDark, reactId]);

  if (!svg) return <>{fallback}</>;

  const inlineZoomPercent = `${Math.round(inline.scale * 100)}%`;
  const keepToolbarVisible = isTouch || !inline.fitToView || inline.scale !== 1;

  if (showSource) {
    return (
      <pre
        {...markdownDataProps}
        className={cn(
          'group/code relative my-4 max-w-full overflow-auto border border-border bg-surface-1 p-3 break-words whitespace-pre-wrap',
          shape.panel,
          className,
        )}
      >
        <span
          className={cn(
            'float-right -mr-[3px] ml-2 flex items-center gap-0.5',
            !isTouch &&
              'pointer-events-none opacity-0 transition-opacity duration-base group-hover/code:pointer-events-auto group-hover/code:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
          )}
        >
          <ChatMessageAction icon={Eye} label="View diagram" onClick={() => setShowSource(false)} />
          {actions}
        </span>
        <code className="bg-transparent p-0 font-mono text-[0.88em]">{source}</code>
      </pre>
    );
  }

  return (
    <>
      <div
        {...markdownDataProps}
        className={cn(
          'group/code relative my-4 max-w-full border border-border bg-surface-1 p-3',
          shape.panel,
          className,
        )}
        data-mermaid-fit={inline.fitToView ? 'true' : 'false'}
        data-mermaid-scale={String(inline.scale)}
        data-mermaid-theme={isDark ? 'dark' : 'light'}
      >
        {/* Positioned absolutely so the scrollable stage spans 100% width without
         *  a float-induced right column or misplaced scrollbar. */}
        <div
          className={cn(
            'absolute top-2 right-2 z-10 flex items-center gap-0.5 border border-border/60 bg-surface-1/90 px-1 py-0.5 backdrop-blur-sm',
            shape.item,
            !keepToolbarVisible &&
              'pointer-events-none opacity-0 transition-opacity duration-base group-hover/code:pointer-events-auto group-hover/code:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
          )}
        >
          <ChatMessageAction
            icon={Minus}
            label="Zoom out"
            onClick={() => inline.zoomBy(1 / ZOOM_STEP)}
          />
          <button
            aria-label="Reset zoom"
            className={focusRing(
              cn(
                'px-1 font-sans text-ui-11 leading-5 text-muted-foreground tabular-nums transition-colors outline-none hover:bg-muted hover:text-foreground',
                shape.item,
              ),
            )}
            onClick={inline.resetZoom}
            title="Reset zoom (100%)"
            type="button"
          >
            {inlineZoomPercent}
          </button>
          <ChatMessageAction icon={Plus} label="Zoom in" onClick={() => inline.zoomBy(ZOOM_STEP)} />
          <ChatMessageAction
            aria-pressed={inline.fitToView}
            icon={Maximize2}
            label="Fit to view"
            onClick={inline.fit}
          />
          <ChatMessageAction
            icon={Expand}
            label="Expand diagram"
            onClick={(event) => {
              event.stopPropagation();
              if (onExpand) onExpand(svg, naturalWidth);
              else setFullscreenOpen(true);
            }}
          />
          {onEditSource ? (
            <ChatMessageAction icon={PenLine} label="Edit diagram" onClick={onEditSource} />
          ) : (
            <ChatMessageAction
              icon={Code2}
              label="View source"
              onClick={() => setShowSource(true)}
            />
          )}
          {actions}
        </div>
        <div
          className={cn(
            'w-full overflow-auto',
            inline.canPan ? 'cursor-grab active:cursor-grabbing' : 'cursor-default',
          )}
          data-testid="mermaid-stage"
          onDoubleClick={onEditSource}
          ref={inline.setStage}
          {...inline.pointerHandlers}
        >
          {!isExpanded && (
            <div
              className={cn(
                'mx-auto [&_p]:m-0 [&_svg]:block [&_svg]:h-auto',
                inline.fitToView
                  ? '[&_svg]:mx-auto [&_svg]:max-w-full'
                  : 'max-w-none [&_svg]:w-full [&_svg]:max-w-none!',
              )}
              // Safe: Mermaid renders with `securityLevel: 'strict'` (DOMPurify).
              dangerouslySetInnerHTML={{ __html: svg }}
              style={scaledContainerStyle(inline.fitToView, inline.scale, naturalWidth)}
            />
          )}
        </div>
      </div>

      {!onExpand && (
        <MermaidFullscreenDialog
          naturalWidth={naturalWidth}
          onOpenChange={setFullscreenOpen}
          open={fullscreenOpen}
          svg={svg}
        />
      )}
    </>
  );
}
