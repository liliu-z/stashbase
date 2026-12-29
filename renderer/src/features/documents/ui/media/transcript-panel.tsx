/**
 * Borderless editorial transcript view, model-download progress, and clickable
 * timestamped cue list rendered beneath the media player.
 */
import { FileText, RotateCw } from 'lucide-react';
import type { RefObject } from 'react';

import { Button } from '@/components/ui/button';
import {
  activeTranscriptSegmentIndex,
  formatTranscriptTime,
  type MediaTranscriptState,
} from '@/features/documents/domain/transcript';
import { FOCUS_RING } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { ProgressBar } from '@/shared/ui/progress-bar';
import { formatBytes } from '@/shared/utils/format-bytes';

export interface TranscriptPanelProps {
  busy: 'starting' | 'cancelling' | 'downloading' | 'saving' | null;
  currentTimeMs: number;
  error: string | null;
  listRef?: RefObject<HTMLUListElement | null> | undefined;
  onCancel: () => void;
  onDownloadModel: () => void;
  onSaveAsMarkdown?: (() => void) | undefined;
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
  onSaveAsMarkdown,
  onSeek,
  onTranscribe,
  scrollerRef,
  state,
}: TranscriptPanelProps) {
  const shape = useShape();
  if (!state && !error) return null;

  if (state?.status === 'unsupported') {
    return (
      <div className="w-full max-w-2xl px-1 text-caption text-muted-foreground">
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
      <section aria-label="Transcript" className="flex min-h-0 w-full flex-1 flex-col">
        <div className="mx-auto w-full max-w-2xl shrink-0 px-6">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
            <h2 className="text-caption font-medium text-muted-foreground">Transcript</h2>
            <div className="flex items-center gap-1">
              {onSaveAsMarkdown && segments.length > 0 && (
                <Button
                  disabled={busy !== null}
                  leadingIcon={FileText}
                  loading={busy === 'saving'}
                  onClick={onSaveAsMarkdown}
                  size="compact"
                  type="button"
                  variant="ghost"
                >
                  Save as .md
                </Button>
              )}
              <Button
                disabled={busy !== null}
                leadingIcon={RotateCw}
                onClick={onTranscribe}
                size="compact"
                type="button"
                variant="ghost"
              >
                Re-transcribe
              </Button>
            </div>
          </div>
          {error && (
            <p className="pt-2 text-caption break-words text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
        <div
          className="scroll-fade min-h-0 flex-1 overflow-y-auto [--scroll-fade-size:20px]"
          ref={scrollerRef}
        >
          <div className="mx-auto w-full max-w-2xl px-6 pt-3 pb-16">
            {segments.length === 0 ? (
              <p className="py-8 text-center text-caption text-muted-foreground">
                No timestamped speech segments were found.
              </p>
            ) : (
              <ul className="-mx-2.5 space-y-0.5" ref={listRef}>
                {keyedSegments.map(({ isActive, key, segment }) => (
                  <li key={key}>
                    <button
                      aria-current={isActive ? 'true' : undefined}
                      data-segment-start-ms={segment.startMs}
                      className={cn(
                        'group flex w-full cursor-pointer items-baseline gap-4 px-2.5 py-2 text-left transition-colors duration-fast outline-none',
                        shape.item,
                        FOCUS_RING,
                        isActive
                          ? 'bg-active/80 text-foreground'
                          : 'text-foreground/85 hover:bg-hover hover:text-foreground',
                      )}
                      onClick={() => onSeek(segment.startMs)}
                      type="button"
                    >
                      <span
                        className={cn(
                          'min-w-11 shrink-0 font-mono text-caption tabular-nums transition-colors duration-fast',
                          isActive
                            ? 'font-medium text-foreground'
                            : 'text-muted-foreground/70 group-hover:text-muted-foreground',
                        )}
                      >
                        {formatTranscriptTime(segment.startMs)}
                      </span>{' '}
                      <span className="min-w-0 flex-1 text-subtitle leading-relaxed break-words">
                        {segment.text}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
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
    <section aria-label="Transcript" className="w-full max-w-2xl px-1 pt-1">
      {inProgress ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-caption text-muted-foreground" role="status">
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
            <ProgressBar
              className="h-1"
              label="Audio decoder download"
              live
              value={decoderPercent}
            />
          ) : durationMs > 0 ? (
            <ProgressBar className="h-1" label="Transcription progress" live value={percent} />
          ) : null}
        </div>
      ) : modelPhase === 'downloading' || modelPhase === 'verifying' ? (
        <div className="flex flex-col gap-2">
          <span className="text-caption text-muted-foreground" role="status">
            {modelPhase === 'verifying'
              ? 'Verifying local voice model…'
              : modelTotalBytes > 0
                ? `Downloading local voice model (${formatBytes(modelDownloadedBytes)} / ${formatBytes(modelTotalBytes)})…`
                : 'Downloading local voice model…'}
          </span>
          {modelPhase === 'downloading' && modelTotalBytes > 0 && (
            <ProgressBar className="h-1" label="Voice model download" live value={modelPercent} />
          )}
        </div>
      ) : modelPhase && modelPhase !== 'ready' ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {modelPhase === 'failed' ? (
              <p className="text-caption break-words text-destructive" role="alert">
                {modelStatus.error ?? 'The local voice model could not be prepared.'}
              </p>
            ) : (
              <p className="text-caption break-words text-muted-foreground">
                {modelPhase === 'unsupported'
                  ? 'Local voice model is unavailable on this operating system or processor.'
                  : modelTotalBytes > 0
                    ? `Local voice model required (${formatBytes(modelTotalBytes)}).`
                    : 'Local voice model required.'}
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
      ) : error || state?.status === 'failed' ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-caption break-words text-destructive" role="alert">
            {error ?? (state?.error || 'Local transcription failed.')}
          </p>
          <Button
            disabled={busy !== null}
            onClick={onTranscribe}
            size="compact"
            type="button"
            variant="tertiary"
          >
            Retry
          </Button>
        </div>
      ) : (
        <div className="flex justify-center">
          <Button
            disabled={busy !== null}
            leadingIcon={FileText}
            onClick={onTranscribe}
            size="compact"
            type="button"
            variant="tertiary"
          >
            Transcribe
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
