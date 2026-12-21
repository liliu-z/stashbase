import { describe, expect, it } from 'vite-plus/test';

import {
  activeTranscriptSegmentIndex,
  formatTranscriptTime,
  type TranscriptSegment,
} from './transcript';

describe('transcript domain helpers', () => {
  it('formats durations as MM:SS and HH:MM:SS', () => {
    expect(formatTranscriptTime(0)).toBe('00:00');
    expect(formatTranscriptTime(65_900)).toBe('01:05');
    expect(formatTranscriptTime(3_723_000)).toBe('01:02:03');
  });

  it('locates the active segment by playback timestamp', () => {
    const segments: TranscriptSegment[] = [
      { startMs: 1_000, endMs: 5_000, text: 'one' },
      { startMs: 5_000, endMs: 12_000, text: 'two' },
      { startMs: 12_000, endMs: 20_000, text: 'three' },
    ];
    expect(activeTranscriptSegmentIndex([], 500)).toBe(-1);
    expect(activeTranscriptSegmentIndex(segments, 500)).toBe(-1);
    expect(activeTranscriptSegmentIndex(segments, 1_000)).toBe(0);
    expect(activeTranscriptSegmentIndex(segments, 4_999)).toBe(0);
    expect(activeTranscriptSegmentIndex(segments, 5_000)).toBe(1);
    expect(activeTranscriptSegmentIndex(segments, 99_000)).toBe(2);
  });
});
