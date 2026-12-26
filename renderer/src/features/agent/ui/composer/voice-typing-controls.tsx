/**
 * Composer microphone controls for local voice typing, including on-demand
 * offline dictation model download progress, pause/resume, and recording state.
 */
import { Popover } from '@base-ui/react/popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import { LoaderCircle, Mic, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';

import { Button } from '@/components/ui/button';
import { Elevated } from '@/components/ui/elevated';
import { Tooltip } from '@/components/ui/tooltip';
import type { VoiceTypingRuntime } from '@/features/agent/application/voice-typing';
import { useShape } from '@/lib/shape-context';
import { useSize } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { voiceModelQueryKey, type VoiceModelState } from '@/shared/domain/voice-typing';
import { FailureLine } from '@/shared/ui/failure-notice';
import { ProgressBar } from '@/shared/ui/progress-bar';

function formatMb(bytes: number): number {
  return Math.max(1, Math.round(bytes / 1_000_000));
}

function micTooltip(state: VoiceModelState | undefined): string {
  if (!state) return 'Dictate in English';
  switch (state.phase) {
    case 'ready':
      return 'Dictate in English';
    case 'downloading': {
      const percent = Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100));
      return `Downloading offline dictation · ${percent}%`;
    }
    case 'verifying':
      return 'Checking offline dictation model…';
    case 'paused':
      return 'Offline dictation download paused';
    case 'failed':
      return 'Offline dictation download failed';
    case 'unsupported':
      return state.error ?? 'Voice typing is unavailable on this device.';
    case 'missing':
      return `Enable offline dictation · ${formatMb(state.totalBytes)} MB`;
  }
}

export function VoiceTypingMic({ voice }: { voice: VoiceTypingRuntime }) {
  const cache = useQueryClient();
  const shape = useShape();
  const notice = useStore(voice.store, (snapshot) =>
    snapshot.phase === 'idle' ? snapshot.error : null,
  );
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const model = useQuery({
    queryKey: voiceModelQueryKey,
    queryFn: ({ signal }) => voice.ports.speech.model(signal),
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.phase === 'downloading' || query.state.data?.phase === 'verifying'
        ? 1000
        : false,
  });
  const state = model.data;
  const ready = state?.phase === 'ready';
  const unsupported = state?.phase === 'unsupported';
  const downloading = state?.phase === 'downloading' || state?.phase === 'verifying';

  if (ready && open) setOpen(false);

  const runCommand = async (action: 'stop' | 'resume' | 'retry') => {
    if (busy) return;
    setBusy(true);
    setCommandError(null);
    const controller = new AbortController();
    try {
      const next = await voice.ports.speech.modelCommand(action, controller.signal);
      cache.setQueryData(voiceModelQueryKey, next);
      void cache.invalidateQueries({ queryKey: voiceModelQueryKey });
    } catch {
      setCommandError('Could not update offline dictation right now. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (ready || unsupported || !state) {
    return (
      <>
        <Tooltip
          content={notice ?? micTooltip(state)}
          side="top"
          {...(notice ? { className: 'max-w-64 whitespace-normal', forceOpen: true } : {})}
        >
          <span className="inline-flex">
            <Button
              aria-label="Dictate in English"
              disabled={!ready}
              onClick={() => void voice.start()}
              size="icon-compact"
              variant="ghost"
            >
              <Mic />
            </Button>
          </span>
        </Tooltip>
        {notice && (
          <span className="sr-only" role="status" aria-live="polite">
            {notice}
          </span>
        )}
      </>
    );
  }

  const totalMb = formatMb(state.totalBytes);
  const downloadedMb = Math.round(state.downloadedBytes / 1_000_000);
  const percent = Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100));

  return (
    <Popover.Root onOpenChange={setOpen} open={open}>
      <Tooltip content={micTooltip(state)} side="top">
        <span className="relative inline-flex">
          <Popover.Trigger
            render={
              <Button aria-label="Dictate in English" size="icon-compact" variant="ghost">
                {downloading ? (
                  <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" />
                ) : (
                  <Mic />
                )}
              </Button>
            }
          />
        </span>
      </Tooltip>
      <Popover.Portal>
        <Popover.Positioner align="end" className="z-50 outline-none" side="top" sideOffset={6}>
          <Popover.Popup
            aria-label="Offline dictation"
            className={cn(
              'flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-2.5 p-3 outline-none',
              shape.card,
            )}
            render={<Elevated offset={2} shadowLevel={3} />}
          >
            <div className="flex flex-col gap-1">
              <p className="m-0 text-ui-13 font-medium text-foreground">
                {state.phase === 'missing'
                  ? `Enable offline dictation · ${totalMb} MB`
                  : state.phase === 'downloading'
                    ? 'Downloading offline dictation'
                    : state.phase === 'verifying'
                      ? 'Checking voice model…'
                      : state.phase === 'paused'
                        ? 'Offline dictation paused'
                        : 'Offline dictation download failed'}
              </p>
              <p className="m-0 text-caption text-muted-foreground">
                {state.phase === 'missing'
                  ? 'Downloads an English speech model once so dictation works offline on this computer.'
                  : state.phase === 'downloading'
                    ? `${downloadedMb} / ${totalMb} MB (${percent}%)`
                    : state.phase === 'verifying'
                      ? 'Verifying the downloaded speech model.'
                      : state.phase === 'paused'
                        ? `${downloadedMb} / ${totalMb} MB downloaded.`
                        : (state.error ?? 'Check your connection and try again.')}
              </p>
            </div>
            {state.phase === 'downloading' && (
              <ProgressBar
                className="h-1 w-full"
                label="Offline dictation download"
                live
                value={percent}
              />
            )}
            {commandError && (
              <FailureLine className="m-0" tone="input">
                {commandError}
              </FailureLine>
            )}
            <div className="flex items-center justify-end gap-2">
              {state.phase === 'missing' && (
                <Button
                  disabled={busy}
                  loading={busy}
                  onClick={() => void runCommand('resume')}
                  size="compact"
                >
                  Download
                </Button>
              )}
              {state.phase === 'paused' && (
                <Button
                  disabled={busy}
                  loading={busy}
                  onClick={() => void runCommand('resume')}
                  size="compact"
                >
                  Resume
                </Button>
              )}
              {state.phase === 'downloading' && (
                <Button
                  disabled={busy}
                  onClick={() => void runCommand('stop')}
                  size="compact"
                  variant="tertiary"
                >
                  Stop
                </Button>
              )}
              {state.phase === 'failed' && (
                <Button
                  disabled={busy}
                  loading={busy}
                  onClick={() => void runCommand('retry')}
                  size="compact"
                  variant="tertiary"
                >
                  Retry
                </Button>
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function VoiceTypingControls({ voice }: { voice: VoiceTypingRuntime }) {
  const state = useStore(voice.store);
  const reducedMotion = useReducedMotion();
  const sizeClasses = useSize();
  const stopButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    stopButton.current?.focus();
  }, []);
  const elapsed = `${Math.floor(state.seconds / 60)}:${String(Math.floor(state.seconds % 60)).padStart(2, '0')}`;
  const recording = state.phase === 'recording' || state.phase === 'starting';
  const label =
    state.phase === 'starting'
      ? 'Starting microphone…'
      : state.phase === 'recording'
        ? 'Recording'
        : state.phase === 'processing'
          ? 'Transcribing…'
          : (state.error ?? 'Recording needs attention');
  const bars = Array.from({ length: 40 }, (_, index) => {
    const level = reducedMotion
      ? (state.levels.at(-1) ?? 0)
      : (state.levels[index - (40 - state.levels.length)] ?? 0);
    const height = Math.max(2, Math.min(20, level * 20));
    return `M${index * 4 + 2},${12 - height / 2}v${height}`;
  }).join(' ');
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-2',
        sizeClasses.nestedControl,
      )}
    >
      <span aria-live="polite" role="status" className="min-w-0 text-caption text-muted-foreground">
        {label}
      </span>
      {state.phase === 'recording' && (
        <span
          role="timer"
          aria-label="Recording duration"
          aria-live="off"
          className="text-caption text-muted-foreground tabular-nums"
        >
          {elapsed}
        </span>
      )}
      {state.phase === 'recording' && (
        <svg aria-hidden viewBox="0 0 160 24" className="h-6 min-w-12 flex-1 text-muted-foreground">
          <path d={bars} stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      )}
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        {recording ? (
          <>
            <Button
              key="cancel-recording"
              size="compact"
              variant="tertiary"
              onClick={() => void voice.cancel()}
            >
              Cancel
            </Button>
            <Button
              key="stop"
              ref={stopButton}
              aria-label="Stop recording"
              size="icon-compact"
              variant="primary"
              onClick={() => void voice.stop()}
            >
              <Square fill="currentColor" />
            </Button>
          </>
        ) : state.phase === 'processing' ? (
          <Button
            key="cancel"
            size="compact"
            variant="tertiary"
            onClick={() => void voice.cancel()}
          >
            Cancel
          </Button>
        ) : (
          <>
            <Button
              key="retry"
              size="compact"
              variant="tertiary"
              onClick={() => void voice.retry()}
            >
              Retry transcription
            </Button>
            {state.completedText && (
              <Button
                key="keep"
                size="compact"
                variant="tertiary"
                onClick={() => void voice.keepCompleted()}
              >
                Keep completed text
              </Button>
            )}
            <Button
              key="discard"
              size="compact"
              variant="tertiary"
              onClick={() => void voice.cancel()}
            >
              Discard recording
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
