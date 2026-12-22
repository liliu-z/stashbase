import { hasOnDemandDerivedSupport } from '@/contracts/file-formats';

type SpeechModelPhase =
  | 'unsupported'
  | 'missing'
  | 'paused'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'failed';

export interface SpeechModelStatus {
  readonly phase: SpeechModelPhase;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly error: string | null;
}

type MediaTranscriptStatus =
  | 'none'
  | 'queued'
  | 'transcribing'
  | 'yielded'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'unsupported';

export interface TranscriptSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

interface MediaTranscriptProgress {
  readonly phase:
    | 'queued'
    | 'downloading-decoder'
    | 'verifying-decoder'
    | 'transcribing'
    | 'yielded';
  readonly decodedMs?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly downloadedBytes?: number | undefined;
  readonly totalBytes?: number | undefined;
}

export interface MediaTranscriptState {
  readonly status: MediaTranscriptStatus;
  readonly segments?: readonly TranscriptSegment[] | undefined;
  readonly progress?: MediaTranscriptProgress | undefined;
  readonly error?: string | undefined;
  readonly modelStatus?: SpeechModelStatus | undefined;
}

/** Formats milliseconds into `MM:SS` or `HH:MM:SS` for transcript cues. */
export function formatTranscriptTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Returns the index of the latest transcript segment whose start is <= `currentTimeMs`,
 *  or `-1` if none has begun yet. */
export function activeTranscriptSegmentIndex(
  segments: readonly TranscriptSegment[],
  currentTimeMs: number,
): number {
  if (segments.length === 0 || !Number.isFinite(currentTimeMs) || currentTimeMs < 0) return -1;
  let match = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment) continue;
    if (segment.startMs <= currentTimeMs) match = i;
    else break;
  }
  return match;
}

/** Returns true when `path` is eligible for on-demand local transcription. */
export function canTranscribeMediaPath(path: string): boolean {
  return hasOnDemandDerivedSupport(path);
}
