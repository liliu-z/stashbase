/** Lazy Mermaid loader, serialized renderer, and zoom/pan viewport state. */
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

type MermaidModule = (typeof import('mermaid'))['default'];

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;

let mermaidPromise: Promise<MermaidModule> | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let initializedTheme: 'dark' | 'default' | null = null;

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => mod.default)
      .catch((error) => {
        mermaidPromise = null;
        throw error;
      });
  }
  return mermaidPromise;
}

/** Serialize Mermaid initialization and rendering because `mermaid.initialize`
 *  mutates module-global configuration shared across all diagrams. */
export function renderMermaidSvg(
  elementId: string,
  source: string,
  isDark: boolean,
  isCancelled: () => boolean,
): Promise<string> {
  const run = renderQueue.then(async () => {
    if (isCancelled()) return '';
    const mermaid = await loadMermaid();
    if (isCancelled()) return '';

    const theme = isDark ? 'dark' : 'default';
    if (initializedTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme,
        // Pure SVG labels avoid foreignObject clipping and prose CSS interference.
        htmlLabels: false,
        flowchart: { htmlLabels: false },
      });
      initializedTheme = theme;
    }

    const { svg } = await mermaid.render(elementId, source);
    return svg;
  });

  // Never let a single syntax error break subsequent queued renders.
  renderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function parseSvgNaturalWidth(svg: string): number | null {
  const viewBoxMatch = /\bviewBox=["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+[\d.]+\s*["']/iu.exec(svg);
  if (viewBoxMatch?.[1]) {
    const width = Number(viewBoxMatch[1]);
    if (Number.isFinite(width) && width > 0) return width;
  }
  const maxWidthMatch = /\bmax-width:\s*([\d.]+)px/iu.exec(svg);
  if (maxWidthMatch?.[1]) {
    const width = Number(maxWidthMatch[1]);
    if (Number.isFinite(width) && width > 0) return width;
  }
  return null;
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

export function useDiagramViewport() {
  const [scale, setScale] = useState(1);
  const [fitToView, setFitToView] = useState(true);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);

  const zoomBy = useCallback((factor: number) => {
    setFitToView(false);
    setScale((current) => clampScale(Number((current * factor).toFixed(3))));
  }, []);

  const resetZoom = useCallback(() => {
    setFitToView(false);
    setScale(1);
    if (stage) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
  }, [stage]);

  const fit = useCallback(() => {
    setFitToView(true);
    setScale(1);
    if (stage) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
  }, [stage]);

  const panBy = useCallback(
    (dx: number, dy: number) => {
      if (!stage) return;
      stage.scrollLeft -= dx;
      stage.scrollTop -= dy;
    },
    [stage],
  );

  useEffect(() => {
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [stage, zoomBy]);

  const canPan = !fitToView || scale !== 1;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canPan || event.button !== 0) return;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || dragRef.current.id !== event.pointerId) return;
    const dx = event.clientX - dragRef.current.x;
    const dy = event.clientY - dragRef.current.y;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    panBy(dx, dy);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id === event.pointerId) dragRef.current = null;
  };

  return {
    scale,
    fitToView,
    canPan,
    setStage,
    zoomBy,
    resetZoom,
    fit,
    panBy,
    pointerHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
    },
  };
}
