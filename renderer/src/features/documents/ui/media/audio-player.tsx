/**
 * Minimal monochrome audio playback bar built on StashBase tokens and backed
 * by the native `<audio>` element for codec support and media event sync.
 */
import { Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useState, type CSSProperties, type SyntheticEvent } from 'react';

import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { formatTranscriptTime } from '@/features/documents/domain/transcript';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

import './audio-player.css';

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;

export interface AudioPlayerProps {
  assignMedia: (element: HTMLMediaElement | null) => (() => void) | undefined;
  currentTimeMs: number;
  mediaRef: React.RefObject<HTMLMediaElement | null>;
  name: string;
  onError: () => void;
  onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => void;
  onSeekToSec: (seconds: number) => void;
  onTimeSync: (event: SyntheticEvent<HTMLMediaElement>) => void;
}

export function AudioPlayer({
  assignMedia,
  currentTimeMs,
  mediaRef,
  name,
  onError,
  onLoadedMetadata,
  onSeekToSec,
  onTimeSync,
}: AudioPlayerProps) {
  const shape = useShape();
  const [playing, setPlaying] = useState(false);
  const [durationSec, setDurationSec] = useState(0);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);

  const syncDuration = useCallback((element: HTMLMediaElement) => {
    const next = element.duration;
    setDurationSec(Number.isFinite(next) && next > 0 ? next : 0);
  }, []);

  const handleLoadedMetadata = useCallback(
    (event: SyntheticEvent<HTMLMediaElement>) => {
      syncDuration(event.currentTarget);
      onLoadedMetadata(event);
    },
    [onLoadedMetadata, syncDuration],
  );

  const handleDurationChange = useCallback(
    (event: SyntheticEvent<HTMLMediaElement>) => {
      syncDuration(event.currentTarget);
    },
    [syncDuration],
  );

  const togglePlay = useCallback(() => {
    const element = mediaRef.current;
    if (!element) return;
    if (element.paused) {
      void element.play()?.catch?.(
        // swallowed: playback failures surface via media element events
        () => undefined,
      );
    } else {
      element.pause();
    }
  }, [mediaRef]);

  const toggleMute = useCallback(() => {
    const element = mediaRef.current;
    if (!element) return;
    const next = !element.muted;
    element.muted = next;
    setMuted(next);
  }, [mediaRef]);

  const cycleRate = useCallback(() => {
    const element = mediaRef.current;
    const index = PLAYBACK_RATES.findIndex((rate) => rate === playbackRate);
    const next = PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length] ?? 1;
    setPlaybackRate(next);
    if (element) element.playbackRate = next;
  }, [mediaRef, playbackRate]);

  const currentSec = Math.max(0, currentTimeMs / 1000);
  const clampedSec = durationSec > 0 ? Math.min(currentSec, durationSec) : 0;
  const progressPercent = durationSec > 0 ? Math.min(100, (clampedSec / durationSec) * 100) : 0;
  const durationMs = Math.round(durationSec * 1000);
  const rateLabel = `${playbackRate}×`;

  return (
    <div
      className={cn(
        'flex w-full items-center gap-2.5 bg-surface-3 px-2.5 py-2 shadow-surface-2',
        shape.container,
      )}
    >
      <audio
        aria-label={`${name} playback`}
        className="hidden"
        onDurationChange={handleDurationChange}
        onEnded={() => setPlaying(false)}
        onError={onError}
        onLoadedMetadata={handleLoadedMetadata}
        onPause={() => setPlaying(false)}
        onPlay={() => setPlaying(true)}
        onRateChange={(event) => setPlaybackRate(event.currentTarget.playbackRate || 1)}
        onSeeked={onTimeSync}
        onTimeUpdate={onTimeSync}
        onVolumeChange={(event) => setMuted(event.currentTarget.muted)}
        preload="metadata"
        ref={assignMedia}
      />

      <Tooltip content={playing ? 'Pause' : 'Play'}>
        <Button
          aria-label={playing ? 'Pause' : 'Play'}
          className="shrink-0"
          onClick={togglePlay}
          size="icon-compact"
          type="button"
          variant="primary"
        >
          {playing ? (
            <Pause aria-hidden="true" fill="currentColor" />
          ) : (
            <Play aria-hidden="true" className="translate-x-[0.5px]" fill="currentColor" />
          )}
        </Button>
      </Tooltip>

      <input
        aria-label="Seek"
        aria-valuetext={
          durationMs > 0
            ? `${formatTranscriptTime(currentTimeMs)} of ${formatTranscriptTime(durationMs)}`
            : formatTranscriptTime(currentTimeMs)
        }
        className="media-scrubber min-w-12 flex-1"
        disabled={durationSec <= 0}
        max={durationSec > 0 ? durationSec : 0}
        min={0}
        onChange={(event) => onSeekToSec(Number(event.currentTarget.value))}
        step={0.1}
        style={{ '--slider-progress': `${progressPercent}%` } as CSSProperties}
        type="range"
        value={clampedSec}
      />

      <span
        aria-live="off"
        className="shrink-0 font-mono text-caption text-muted-foreground tabular-nums select-none"
      >
        <span className="text-foreground/80">{formatTranscriptTime(currentTimeMs)}</span>
        {durationMs > 0 && (
          <>
            <span className="mx-1 text-muted-foreground/40">/</span>
            <span>{formatTranscriptTime(durationMs)}</span>
          </>
        )}
      </span>

      <Tooltip content="Playback speed">
        <Button
          aria-label={`Playback speed ${rateLabel}`}
          className="shrink-0 px-1.5 font-mono text-caption tabular-nums"
          onClick={cycleRate}
          size="compact"
          type="button"
          variant="ghost"
        >
          {rateLabel}
        </Button>
      </Tooltip>

      <Tooltip content={muted ? 'Unmute' : 'Mute'}>
        <Button
          aria-label={muted ? 'Unmute' : 'Mute'}
          className="shrink-0"
          onClick={toggleMute}
          size="icon-compact"
          type="button"
          variant="ghost"
        >
          {muted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
        </Button>
      </Tooltip>
    </div>
  );
}
