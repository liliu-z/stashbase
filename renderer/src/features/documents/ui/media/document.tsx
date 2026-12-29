/**
 * Media playback document view with optional on-demand local transcript panel
 * and timestamped search/cue seek synchronization.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  DocumentFindController,
  DocumentNavigationRuntime,
  FindMatchInfo,
  FindOptions,
} from '@/features/documents/application/navigation-runtime';
import type {
  MediaDocumentAsset,
  MediaTranscriptPort,
} from '@/features/documents/application/ports';
import type { DocumentSearchTarget } from '@/features/documents/domain/location';
import { mediaKind } from '@/features/documents/domain/media';
import { canTranscribeMediaPath } from '@/features/documents/domain/transcript';
import type { MediaTranscriptState } from '@/features/documents/domain/transcript';
import { createMarkdownFindController } from '@/features/documents/ui/markdown/find-controller';
import type { DocumentNavigationTarget } from '@/features/documents/ui/source/viewer';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';

import { AudioPlayer } from './audio-player';
import { TranscriptPanel } from './transcript-panel';

const TRANSCRIPT_POLL_MS = 750;
const TRANSCRIPT_POLL_ERROR_MS = 2_000;

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** Direct source playback; unsupported codecs remain ordinary project files. */
export function MediaDocument({
  active,
  isExternal = false,
  name,
  navigation,
  onNavigate,
  path,
  resource,
  source,
  tabId,
  transcriptApi,
}: {
  active: boolean;
  isExternal?: boolean | undefined;
  name: string;
  navigation?: DocumentNavigationRuntime | undefined;
  onNavigate?: ((target: DocumentNavigationTarget) => void) | undefined;
  path: string;
  resource: MediaDocumentAsset;
  source?: SourceReference | undefined;
  tabId?: string | undefined;
  transcriptApi?: MediaTranscriptPort | undefined;
}) {
  const shape = useShape();
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const pendingSeekSecRef = useRef<number | null>(null);
  const transcriptScrollerRef = useRef<HTMLDivElement | null>(null);
  const transcriptListRef = useRef<HTMLUListElement | null>(null);
  const findOwnerRef = useRef(Symbol('media-find'));
  const [unavailable, setUnavailable] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [transcript, setTranscript] = useState<MediaTranscriptState | null>(null);
  const [busy, setBusy] = useState<'starting' | 'cancelling' | 'downloading' | 'saving' | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const canTranscribe = Boolean(
    source && transcriptApi && !isExternal && canTranscribeMediaPath(path),
  );

  const assignMedia = useCallback(
    (element: HTMLMediaElement | null) => {
      if (!element) return;
      element.setAttribute('src', resource.url);
      mediaRef.current = element;
      return () => {
        mediaRef.current = null;
        element.pause();
        element.removeAttribute('src');
        element.load();
      };
    },
    [resource.url],
  );

  useEffect(() => {
    if (!active) mediaRef.current?.pause();
  }, [active]);

  const shouldPoll =
    canTranscribe &&
    active &&
    (transcript?.status === 'queued' ||
      transcript?.status === 'transcribing' ||
      transcript?.status === 'yielded' ||
      transcript?.modelStatus?.phase === 'downloading' ||
      transcript?.modelStatus?.phase === 'verifying');

  useEffect(() => {
    if (!canTranscribe || !source || !transcriptApi || !active) return;
    const controller = new AbortController();

    void transcriptApi
      .load(source, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setTranscript(next);
        setError(null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(errorText(err, 'Could not load transcript status.'));
      });

    return () => {
      controller.abort();
    };
  }, [active, canTranscribe, source, transcriptApi]);

  useEffect(() => {
    if (!shouldPoll || !canTranscribe || !source || !transcriptApi) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedulePoll = (delayMs = TRANSCRIPT_POLL_MS) => {
      timer = setTimeout(() => {
        void transcriptApi
          .load(source, controller.signal)
          .then((next) => {
            if (controller.signal.aborted) return;
            setTranscript(next);
            setError(null);
            const keepPolling =
              next.status === 'queued' ||
              next.status === 'transcribing' ||
              next.status === 'yielded' ||
              next.modelStatus?.phase === 'downloading' ||
              next.modelStatus?.phase === 'verifying';
            if (keepPolling) schedulePoll(TRANSCRIPT_POLL_MS);
          })
          .catch((err) => {
            if (controller.signal.aborted) return;
            setError(errorText(err, 'Could not load transcript status.'));
            schedulePoll(TRANSCRIPT_POLL_ERROR_MS);
          });
      }, delayMs);
    };

    schedulePoll();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [canTranscribe, shouldPoll, source, transcriptApi]);

  const actionControllerRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      actionControllerRef.current?.abort();
    },
    [],
  );

  const runAction = useCallback(
    async (
      kind: 'starting' | 'cancelling' | 'downloading' | 'saving',
      fn: (signal: AbortSignal) => Promise<void>,
    ) => {
      actionControllerRef.current?.abort();
      const controller = new AbortController();
      actionControllerRef.current = controller;
      setBusy(kind);
      setError(null);
      try {
        await fn(controller.signal);
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(errorText(err, 'Request failed.'));
        }
      } finally {
        if (!controller.signal.aborted) setBusy(null);
      }
    },
    [],
  );

  const handleTranscribe = useCallback(() => {
    if (!source || !transcriptApi) return;
    void runAction('starting', async (signal) => {
      const next = await transcriptApi.start(source, signal);
      if (!signal.aborted) setTranscript(next);
    });
  }, [runAction, source, transcriptApi]);

  const handleCancel = useCallback(() => {
    if (!source || !transcriptApi) return;
    void runAction('cancelling', async (signal) => {
      await transcriptApi.cancel(source, signal);
      const next = await transcriptApi.load(source, signal);
      if (!signal.aborted) setTranscript(next);
    });
  }, [runAction, source, transcriptApi]);

  const handleDownloadModel = useCallback(() => {
    if (!source || !transcriptApi) return;
    void runAction('downloading', async (signal) => {
      await transcriptApi.downloadModel(signal);
      const next = await transcriptApi.load(source, signal);
      if (!signal.aborted) setTranscript(next);
    });
  }, [runAction, source, transcriptApi]);

  const handleSaveAsMarkdown = useCallback(() => {
    if (!source || !transcriptApi) return;
    void runAction('saving', async (signal) => {
      const saved = await transcriptApi.saveAsMarkdown(source, signal);
      if (signal.aborted) return;
      onNavigate?.({ source: { folderPath: source.folderPath, path: saved.path } });
    });
  }, [onNavigate, runAction, source, transcriptApi]);

  const handleSeekToSec = useCallback((seconds: number) => {
    const safeSec = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    setCurrentTimeMs(Math.round(safeSec * 1000));
    const element = mediaRef.current;
    if (!element || element.readyState === 0) {
      pendingSeekSecRef.current = safeSec;
      return;
    }
    pendingSeekSecRef.current = null;
    element.currentTime = safeSec;
  }, []);

  const handleSeek = useCallback((timestampMs: number) => {
    const seconds = Math.max(0, timestampMs / 1000);
    setCurrentTimeMs(Math.max(0, timestampMs));
    const element = mediaRef.current;
    if (!element || element.readyState === 0) {
      pendingSeekSecRef.current = seconds;
      return;
    }
    pendingSeekSecRef.current = null;
    element.currentTime = seconds;
    void element.play()?.catch?.(
      // swallowed: autoplay or playback rejection is handled by media events
      () => undefined,
    );
  }, []);

  const handleLoadedMetadata = useCallback((event: React.SyntheticEvent<HTMLMediaElement>) => {
    const pendingSec = pendingSeekSecRef.current;
    if (pendingSec == null) return;
    pendingSeekSecRef.current = null;
    const element = event.currentTarget;
    element.currentTime = pendingSec;
    setCurrentTimeMs(Math.round(pendingSec * 1000));
    void element.play()?.catch?.(
      // swallowed: autoplay or playback rejection is handled by media events
      () => undefined,
    );
  }, []);

  const handleTimeSync = useCallback((event: React.SyntheticEvent<HTMLMediaElement>) => {
    setCurrentTimeMs(Math.round(event.currentTarget.currentTime * 1000));
  }, []);

  const transcriptReady = canTranscribe && transcript?.status === 'ready';
  const transcriptSettled = !canTranscribe || transcript !== null || error !== null;

  useEffect(() => {
    if (!navigation || !tabId || !active || !transcriptSettled) return;

    const listEl = transcriptReady ? transcriptListRef.current : null;
    const scrollerEl = transcriptReady ? transcriptScrollerRef.current : null;
    const base = listEl && scrollerEl ? createMarkdownFindController(listEl, scrollerEl) : null;

    const emptyMatch = (): FindMatchInfo => ({ current: 0, total: 0 });
    const controller: DocumentFindController = {
      close: () => base?.close(),
      next: () => (base ? base.next() : emptyMatch()),
      previous: () => (base ? base.previous() : emptyMatch()),
      restoreQuery: (query: string, options: FindOptions) =>
        base?.restoreQuery
          ? base.restoreQuery(query, options)
          : base
            ? base.setQuery(query, options)
            : emptyMatch(),
      setQuery: (query: string, options: FindOptions) =>
        base ? base.setQuery(query, options) : emptyMatch(),
      locateTarget: (target: DocumentSearchTarget) => {
        if (!transcriptReady) {
          return { current: 0, located: false, total: 0 };
        }
        const timestampMs = target.timestampMs;
        if (timestampMs !== undefined) {
          handleSeek(timestampMs);
          const cue = listEl?.querySelector<HTMLElement>(
            `[data-segment-start-ms="${Math.max(0, Math.floor(timestampMs))}"]`,
          );
          cue?.scrollIntoView?.({ block: 'center' });
        }
        if (!base) {
          return { current: 0, located: timestampMs !== undefined, total: 0 };
        }
        let info = base.setQuery(target.query, target) as FindMatchInfo;
        const steps = Math.min(Math.max(0, target.occurrenceIndex), Math.max(0, info.total - 1));
        for (let i = 0; i < steps; i += 1) {
          info = base.next() as FindMatchInfo;
        }
        return {
          ...info,
          located: timestampMs !== undefined || info.total > 0,
        };
      },
    };

    const release = navigation.claimFind(tabId, findOwnerRef.current, controller);
    return () => {
      base?.dispose();
      release();
    };
  }, [active, handleSeek, navigation, tabId, transcriptReady, transcriptSettled]);

  const isVideo = mediaKind(path) === 'video';

  return (
    <section
      aria-label="Media playback"
      className={
        transcriptReady
          ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
          : 'flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-6 py-8'
      }
    >
      <div
        className={cn(
          transcriptReady
            ? isVideo
              ? 'flex max-h-[45%] w-full shrink-0 justify-center px-6 pt-5 pb-4'
              : 'mx-auto w-full max-w-2xl shrink-0 px-6 pt-5 pb-4'
            : isVideo
              ? 'flex w-full max-w-3xl shrink-0 justify-center'
              : 'w-full max-w-2xl shrink-0',
        )}
      >
        {unavailable ? (
          <p className="text-center text-caption text-muted-foreground" role="status">
            This file cannot be played here. Open the source in an external application.
          </p>
        ) : isVideo ? (
          // Local source preview has no supplied caption track.
          <video
            aria-label={`${name} playback`}
            className={cn(
              'max-w-full bg-background shadow-surface-2',
              shape.container,
              transcriptReady ? 'max-h-full' : 'max-h-[70vh]',
            )}
            controls
            onError={() => setUnavailable(true)}
            onLoadedMetadata={handleLoadedMetadata}
            onSeeked={handleTimeSync}
            onTimeUpdate={handleTimeSync}
            preload="metadata"
            ref={assignMedia}
          />
        ) : (
          <AudioPlayer
            assignMedia={assignMedia}
            currentTimeMs={currentTimeMs}
            mediaRef={mediaRef}
            name={name}
            onError={() => setUnavailable(true)}
            onLoadedMetadata={handleLoadedMetadata}
            onSeekToSec={handleSeekToSec}
            onTimeSync={handleTimeSync}
          />
        )}
      </div>
      {canTranscribe && (
        <TranscriptPanel
          busy={busy}
          currentTimeMs={currentTimeMs}
          error={error}
          listRef={transcriptListRef}
          onCancel={handleCancel}
          onDownloadModel={handleDownloadModel}
          onSaveAsMarkdown={handleSaveAsMarkdown}
          onSeek={handleSeek}
          onTranscribe={handleTranscribe}
          scrollerRef={transcriptScrollerRef}
          state={transcript}
        />
      )}
    </section>
  );
}
