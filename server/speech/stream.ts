/** A native buffered stream is finalized before reset, including its right
 * context. Native Parakeet retains its input, so every stream has a finite cap. */
import type { Session, Stream, Token } from 'transcribe-cpp';
import type { TranscriptSegment } from '../../shared/protocols/http/media-transcript.ts';
import { SPEECH_STREAM_OPTIONS, SPEECH_SEGMENT_MAX_SAMPLES } from './model-manifest.ts';

const SEGMENT_PAUSE_SPLIT_MS = 800;
const SEGMENT_MAX_DURATION_MS = 15_000;
const SENTENCE_END_RE = /[.?!]["')\]]*$/u;

export function createBufferedRecognition(createSession: () => Session) {
  let session: Session | undefined;
  let stream: Stream | undefined;
  let samples = 0;
  let limit = SPEECH_SEGMENT_MAX_SAMPLES;
  const completed: Array<{ offset: number; text: string; tokens: Token[] }> = [];
  let offset = 0;
  const dispose = () => {
    stream?.reset();
    stream = undefined;
    session?.dispose();
    session = undefined;
    samples = 0;
  };
  async function begin() {
    session = createSession();
    const milliseconds = session.limits.effectiveMaxAudioMs;
    limit = Number.isFinite(milliseconds) && milliseconds > 0
      ? Math.min(SPEECH_SEGMENT_MAX_SAMPLES, Math.floor(milliseconds * 16))
      : SPEECH_SEGMENT_MAX_SAMPLES;
    if (limit < 1) throw new Error('The speech runtime returned an invalid audio limit');
    stream = await session.stream(SPEECH_STREAM_OPTIONS);
  }
  async function finalize() {
    if (!stream) return;
    const result = await stream.finalize();
    if (!result.isFinal || stream.state !== 'finished') throw new Error('Recognition stopped before completion');
    const text = stream.text.full.trim();
    completed.push({ offset, text, tokens: stream.snapshot.tokens });
    offset += samples;
    dispose();
  }
  return {
    async feed(pcm: Float32Array) {
      for (let offset = 0; offset < pcm.length;) {
        if (!stream) await begin();
        const count = Math.min(limit - samples, pcm.length - offset);
        await stream!.feed(pcm.subarray(offset, offset + count));
        samples += count;
        offset += count;
        if (samples === limit) await finalize();
      }
    },
    async finish(range: { startSample?: number; endSample?: number } = {}) {
      await finalize();
      if (!range.startSample && range.endSample === undefined) return completed.map((part) => part.text).filter(Boolean).join(' ');
      return completed.map((part) => ownedWords(part.tokens, (range.startSample ?? 0) / 16 - part.offset / 16, (range.endSample ?? Infinity) / 16 - part.offset / 16, part.text).map((word) => word.text).join('').trim()).filter(Boolean).join(' ');
    },
    /** Finalize and return concatenated text plus token-derived segments with
     *  timestamps relative to the start of this recognition instance (`0` ms). */
    async finishTimed(range: { startSample?: number; endSample?: number } = {}): Promise<{ text: string; segments: TranscriptSegment[] }> {
      await finalize();
      const timedWords: Array<{ text: string; startMs: number; endMs: number }> = [];
      for (const part of completed) {
        const fromMs = (range.startSample ?? 0) / 16 - part.offset / 16;
        const untilMs = (range.endSample ?? Infinity) / 16 - part.offset / 16;
        const baseMs = part.offset / 16;
        for (const word of ownedWords(part.tokens, fromMs, untilMs, part.text)) {
          const startMs = Math.max(0, Math.round(baseMs + word.start));
          const endMs = Math.max(startMs, Math.round(baseMs + word.end));
          timedWords.push({ text: word.text, startMs, endMs });
        }
      }
      const segments = groupWordsIntoSegments(timedWords);
      const text = (!range.startSample && range.endSample === undefined && !segments.length)
        ? completed.map((part) => part.text).filter(Boolean).join(' ')
        : segments.map((segment) => segment.text).join(' ').trim();
      return { text, segments };
    },
    dispose,
  };
}

/** Own whole words by their acoustic start time, never by matching strings:
 * repeated words are valid speech, and BPE pieces must not be split at a cut. */
function ownedWords(
  tokens: Token[],
  fromMs: number,
  untilMs: number,
  text: string,
): Array<{ text: string; start: number; end: number }> {
  if (!tokens.length && text) throw new Error('Recognition returned no token timestamps');
  const words: Array<{ text: string; start: number; end: number }> = [];
  for (const token of tokens) {
    if (!Number.isFinite(token.t0Ms) || token.t0Ms < 0) throw new Error('Recognition returned invalid token timestamps');
    const tokenEnd = Number.isFinite(token.t1Ms) && token.t1Ms >= token.t0Ms ? token.t1Ms : token.t0Ms;
    if (!words.length || /^\s/u.test(token.text)) {
      words.push({ text: token.text, start: token.t0Ms, end: tokenEnd });
    } else {
      const current = words[words.length - 1]!;
      current.text += token.text;
      current.end = Math.max(current.end, tokenEnd);
    }
  }
  return words.filter((word) => word.start >= fromMs && word.start < untilMs);
}

function groupWordsIntoSegments(
  words: ReadonlyArray<{ text: string; startMs: number; endMs: number }>,
): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let current: { startMs: number; endMs: number; raw: string } | null = null;
  for (const word of words) {
    if (!word.text.trim()) continue;
    if (!current) {
      current = { startMs: word.startMs, endMs: word.endMs, raw: word.text };
      continue;
    }
    const trimmedPrev = current.raw.trimEnd();
    const gapMs = word.startMs - current.endMs;
    const durationMs = word.startMs - current.startMs;
    if (
      SENTENCE_END_RE.test(trimmedPrev)
      || gapMs >= SEGMENT_PAUSE_SPLIT_MS
      || durationMs >= SEGMENT_MAX_DURATION_MS
    ) {
      const text = current.raw.trim();
      if (text) segments.push({ startMs: current.startMs, endMs: current.endMs, text });
      current = { startMs: word.startMs, endMs: word.endMs, raw: word.text };
    } else {
      current.raw += word.text;
      current.endMs = Math.max(current.endMs, word.endMs);
    }
  }
  if (current) {
    const text = current.raw.trim();
    if (text) segments.push({ startMs: current.startMs, endMs: current.endMs, text });
  }
  return segments;
}
