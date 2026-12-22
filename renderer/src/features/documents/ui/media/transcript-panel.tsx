/**
 * Transcript status, model-download progress, and clickable timestamped cue list
 * rendered beneath the media player for transcribable project recordings.
 */
import type { RefObject } from 'react';

import { Button } from '@/components/ui/button';
import {
  activeTranscriptSegmentIndex,
  formatTranscriptTime,
  type MediaTranscriptState,
} from '@/features/documents/domain/transcript';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { ProgressBar } from '@/shared/ui/progress-bar';
import { formatBytes } from '@/shared/utils/format-bytes';

export interface TranscriptPanelProps {
  busy: 'starting' | 'cancelling' | 'downloading' | null;
  currentTimeMs: number;
  error: string | null;
  listRef?: RefObject<HTMLUListElement | null> | undefined;
  onCancel: () => void;
  onDownloadModel: () => void;
  onSeek: (timestampMs: number) => void;
  onTranscribe: () => void;
  scrollerRef?: RefObject<HTMLDivElement | null> | undefined;
  state: MediaTranscriptState | null;
}

export function TranscriptPanel({
  busy,
  currentTimeMs,
  error,
  listRef,
  onCancel,
  onDownloadModel,
  onSeek,
  onTranscribe,
  scrollerRef,
  state,
}: TranscriptPanelProps) {
  const shape = useShape();
  if (!state && !error) return null;

  if (state?.status === 'unsupported') {
    return (
      <div
        className={cn(
          'w-full max-w-2xl border border-border/60 bg-surface-1/60 px-4 py-3 text-caption text-muted-foreground',
          shape.container,
        )}
      >
        {state.error ?? 'Local transcription is not supported for this file.'}
      </div>
    );
  }

  if (state?.status === 'ready') {
    const segments = state.segments ?? [];
    const activeIndex = activeTranscriptSegmentIndex(segments, currentTimeMs);
    const seenKeys = new Map<string, number>();
    const keyedSegments = segments.map((segment, index) => {
      const baseKey = `${segment.startMs}-${segment.endMs}-${segment.text}`;
      const occurrence = seenKeys.get(baseKey) ?? 0;
      seenKeys.set(baseKey, occurrence + 1);
      return {
        isActive: index === activeIndex,
        key: occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`,
        segment,
      };
    });
    return (
      <section
        aria-label="Transcript"
        className={cn(
          'flex min-h-0 w-full max-w-2xl flex-1 flex-col border border-border/70 bg-surface-1',
          shape.container,
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <h2 className="text-body font-medium text-foreground">Transcript</h2>
            <span className="text-caption text-muted-foreground">
              {segments.length} {segments.length === 1 ? 'segment' : 'segments'}
            </span>
          </div>
          <Button
            disabled={busy !== null}
            onClick={onTranscribe}
            size="compact"
            type="button"
            variant="ghost"
          >
            Re-transcribe
          </Button>
        </div>
        {error && (
          <p
            className="border-b border-border/60 px-4 py-2 text-caption break-words text-destructive"
            role="alert"
          >
            {error}
          </p>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto p-2" ref={scrollerRef}>
          {segments.length === 0 ? (
            <p className="px-2 py-4 text-center text-caption text-muted-foreground">
              No timestamped speech segments were found.
            </p>
          ) : (
            <ul className="space-y-1" ref={listRef}>
              {keyedSegments.map(({ isActive, key, segment }) => (
                <li key={key}>
                  <button
                    aria-current={isActive ? 'true' : undefined}
                    data-segment-start-ms={segment.startMs}
                    className={cn(
                      'flex w-full items-start gap-3 px-2.5 py-1.5 text-left text-body transition-colors',
                      shape.chip,
                      isActive
                        ? 'bg-accent text-foreground'
                        : 'text-foreground/90 hover:bg-accent/50',
                    )}
                    onClick={() => onSeek(segment.startMs)}
                    type="button"
                  >
                    <span className="shrink-0 pt-0.5 font-mono text-caption text-muted-foreground tabular-nums">
                      {formatTranscriptTime(segment.startMs)}
                    </span>{' '}
                    <span className="min-w-0 flex-1 leading-relaxed break-words">
                      {segment.text}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    );
  }

  const modelStatus = state?.modelStatus;
  const modelPhase = modelStatus?.phase;
  const modelTotalBytes = modelStatus?.totalBytes ?? 0;
  const modelDownloadedBytes = modelStatus?.downloadedBytes ?? 0;
  const modelPercent =
    modelTotalBytes > 0
      ? Math.min(100, Math.round((modelDownloadedBytes / modelTotalBytes) * 100))
      : 0;
  const inProgress =
    state?.status === 'queued' || state?.status === 'transcribing' || state?.status === 'yielded';
  const progressPhase = state?.progress?.phase;
  const decoderTotalBytes = state?.progress?.totalBytes ?? 0;
  const decoderDownloadedBytes = state?.progress?.downloadedBytes ?? 0;
  const decoderPercent =
    decoderTotalBytes > 0
      ? Math.min(100, Math.round((decoderDownloadedBytes / decoderTotalBytes) * 100))
      : 0;
  const durationMs = state?.progress?.durationMs ?? 0;
  const decodedMs = state?.progress?.decodedMs ?? 0;
  const percent = durationMs > 0 ? Math.min(100, Math.round((decodedMs / durationMs) * 100)) : 0;

  return (
    <section
      aria-label="Transcript"
      className={cn(
        'w-full max-w-2xl border border-border/70 bg-surface-1 px-4 py-3',
        shape.container,
      )}
    >
      {inProgress ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-body text-foreground" role="status">
              {state.status === 'yielded'
                ? 'Transcription paused while Voice typing is active…'
                : state.status === 'queued'
                  ? 'Queued for local transcription…'
                  : progressPhase === 'verifying-decoder'
                    ? 'Verifying local audio decoder…'
                    : progressPhase === 'downloading-decoder'
                      ? decoderTotalBytes > 0
                        ? `Downloading local audio decoder (${formatBytes(decoderDownloadedBytes)} / ${formatBytes(decoderTotalBytes)})…`
                        : 'Downloading local audio decoder…'
                      : durationMs > 0
                        ? `Transcribing locally (${formatTranscriptTime(decodedMs)} / ${formatTranscriptTime(durationMs)})…`
                        : 'Transcribing locally…'}
            </span>
            <Button
              disabled={busy === 'cancelling'}
              onClick={onCancel}
              size="compact"
              type="button"
              variant="tertiary"
            >
              Cancel
            </Button>
          </div>
          {progressPhase === 'downloading-decoder' && decoderTotalBytes > 0 ? (
            <ProgressBar label="Audio decoder download" live value={decoderPercent} />
          ) : durationMs > 0 ? (
            <ProgressBar label="Transcription progress" live value={percent} />
          ) : null}
        </div>
      ) : modelPhase === 'downloading' || modelPhase === 'verifying' ? (
        <div className="flex flex-col gap-2">
          <span className="text-body text-muted-foreground" role="status">
            {modelPhase === 'verifying'
              ? 'Verifying local voice model…'
              : modelTotalBytes > 0
                ? `Downloading local voice model (${formatBytes(modelDownloadedBytes)} / ${formatBytes(modelTotalBytes)})…`
                : 'Downloading local voice model…'}
          </span>
          {modelPhase === 'downloading' && modelTotalBytes > 0 && (
            <ProgressBar label="Voice model download" live value={modelPercent} />
          )}
        </div>
      ) : modelPhase && modelPhase !== 'ready' ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {modelPhase === 'failed' ? (
              <p className="text-body break-words text-destructive" role="alert">
                {modelStatus.error ?? 'The local voice model could not be prepared.'}
              </p>
            ) : (
              <p className="text-body break-words text-muted-foreground">
                {modelPhase === 'unsupported'
                  ? 'Local voice model is unavailable on this operating system or processor.'
                  : modelTotalBytes > 0
                    ? `Download the local voice model (${formatBytes(modelTotalBytes)}) to transcribe recordings offline.`
                    : 'Download the local voice model to transcribe recordings offline.'}
              </p>
            )}
          </div>
          {modelPhase !== 'unsupported' && (
            <Button
              disabled={busy !== null}
              onClick={onDownloadModel}
              size="compact"
              type="button"
              variant="secondary"
            >
              {modelPhase === 'failed' ? 'Retry model download' : 'Download voice model'}
            </Button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {error ? (
              <p className="text-body break-words text-destructive" role="alert">
                {error}
              </p>
            ) : state?.status === 'failed' ? (
              <p className="text-body break-words text-destructive" role="alert">
                {state.error || 'Local transcription failed.'}
              </p>
            ) : (
              <p className="text-body text-muted-foreground">
                Transcribe this recording locally to search and read timestamped text.
              </p>
            )}
          </div>
          <Button
            disabled={busy !== null}
            onClick={onTranscribe}
            size="compact"
            type="button"
            variant="secondary"
          >
            {state?.status === 'failed' || error ? 'Retry' : 'Transcribe'}
          </Button>
        </div>
      )}
      {error && (inProgress || (modelPhase && modelPhase !== 'ready')) && (
        <p className="mt-2 text-caption break-words text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
