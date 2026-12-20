import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

import { createDocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { MediaTranscriptPort } from '@/features/documents/application/ports';
import type { MediaTranscriptState } from '@/features/documents/domain/transcript';
import { externalSource } from '@/shared/domain/external-source';

import { MediaDocument } from './document';

const resource = {
  kind: 'media' as const,
  url: 'http://127.0.0.1/asset/movie.mp4?v=one',
  version: 'one',
};

const projectWav = { folderPath: '/project/notes', path: 'calls/interview.wav' };

function fakeTranscriptApi(
  initial: MediaTranscriptState,
  overrides: Partial<MediaTranscriptPort> = {},
): MediaTranscriptPort {
  return {
    load: vi.fn(async (): Promise<MediaTranscriptState> => initial),
    start: vi.fn(async (): Promise<MediaTranscriptState> => ({ status: 'queued', modelPhase: 'ready' })),
    cancel: vi.fn(async () => undefined),
    downloadModel: vi.fn(async () => 'ready' as const),
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('plays the original video and releases it when hidden or unmounted', () => {
  const props = { name: 'movie.mp4', path: 'movie.mp4', resource };
  const view = render(<MediaDocument {...props} active />);
  const player = screen.getByLabelText('movie.mp4 playback');
  expect(player.tagName).toBe('VIDEO');
  expect(player.getAttribute('src')).toBe(resource.url);
  view.rerender(<MediaDocument {...props} active={false} />);
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  view.unmount();
  expect(player.hasAttribute('src')).toBe(false);
  expect(HTMLMediaElement.prototype.load).toHaveBeenCalled();
});

it('shows an unavailable preview when the source codec cannot play', () => {
  render(<MediaDocument active name="movie.mp4" path="movie.mp4" resource={resource} />);
  fireEvent.error(screen.getByLabelText('movie.mp4 playback'));
  expect(screen.getByRole('status').textContent).toContain('external application');
  expect(screen.queryByLabelText('movie.mp4 playback')).toBeNull();
});

it('uses an audio player for audio sources', () => {
  render(<MediaDocument active name="voice.wav" path="voice.wav" resource={resource} />);
  expect(screen.getByLabelText('voice.wav playback').tagName).toBe('AUDIO');
});

it('keeps transcription hidden for external file grants', () => {
  const transcriptApi = fakeTranscriptApi({ status: 'none', modelPhase: 'ready' });
  render(
    <MediaDocument
      active
      isExternal
      name="dropped.wav"
      path="/outside/dropped.wav"
      resource={resource}
      source={externalSource('grant-1', 'dropped.wav')}
      transcriptApi={transcriptApi}
    />,
  );
  expect(transcriptApi.load).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('Transcript')).toBeNull();
});

it('prompts to download a missing voice model and starts download on click', async () => {
  const user = userEvent.setup();
  let modelPhase: MediaTranscriptState['modelPhase'] = 'missing';
  const transcriptApi = fakeTranscriptApi(
    { status: 'none', modelPhase: 'missing' },
    {
      load: vi.fn(async () => ({ status: 'none' as const, modelPhase })),
      downloadModel: vi.fn(async () => {
        modelPhase = 'ready';
        return 'ready' as const;
      }),
    },
  );
  render(
    <MediaDocument
      active
      name="interview.wav"
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={transcriptApi}
    />,
  );
  const button = await screen.findByRole('button', { name: 'Download voice model' });
  await user.click(button);
  expect(transcriptApi.downloadModel).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole('button', { name: 'Transcribe' })).toBeTruthy();
});

it('triggers transcription, displays yielded/progress states, and cancels cleanly', async () => {
  const user = userEvent.setup();
  let current: MediaTranscriptState = { status: 'none', modelPhase: 'ready' };
  const transcriptApi = fakeTranscriptApi(current, {
    load: vi.fn(async () => current),
    start: vi.fn(async () => {
      current = {
        status: 'transcribing',
        progress: { phase: 'transcribing', decodedMs: 15_000, durationMs: 60_000 },
        modelPhase: 'ready',
      };
      return current;
    }),
    cancel: vi.fn(async () => {
      current = { status: 'cancelled', modelPhase: 'ready' };
    }),
  });
  render(
    <MediaDocument
      active
      name="interview.wav"
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={transcriptApi}
    />,
  );

  await user.click(await screen.findByRole('button', { name: 'Transcribe' }));
  expect(transcriptApi.start).toHaveBeenCalledWith(projectWav, expect.any(AbortSignal));
  expect(await screen.findByText(/Transcribing locally \(00:15 \/ 01:00\)/)).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(transcriptApi.cancel).toHaveBeenCalledWith(projectWav, expect.any(AbortSignal));
  expect(await screen.findByRole('button', { name: 'Transcribe' })).toBeTruthy();
});

it('surfaces failures with Retry and paused status when Voice typing yields', async () => {
  const apiYielded = fakeTranscriptApi({
    status: 'yielded',
    progress: { phase: 'yielded' },
    modelPhase: 'ready',
  });
  const view = render(
    <MediaDocument
      active
      name="interview.wav"
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={apiYielded}
    />,
  );
  expect(await screen.findByText(/paused while Voice typing is active/i)).toBeTruthy();
  view.unmount();

  const apiFailed = fakeTranscriptApi({
    status: 'failed',
    error: 'Unsupported WAV codec',
    modelPhase: 'ready',
  });
  render(
    <MediaDocument
      active
      name="interview.wav"
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={apiFailed}
    />,
  );
  expect((await screen.findByRole('alert')).textContent).toContain('Unsupported WAV codec');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});

it('renders clickable timestamps, seeks immediately or after loadedmetadata, and highlights active segment', async () => {
  const user = userEvent.setup();
  const transcriptApi = fakeTranscriptApi({
    status: 'ready',
    segments: [
      { startMs: 0, endMs: 12_000, text: 'First point' },
      { startMs: 12_000, endMs: 25_000, text: 'Second point' },
    ],
    modelPhase: 'ready',
  });
  render(
    <MediaDocument
      active
      name="interview.wav"
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={transcriptApi}
    />,
  );

  const player = screen.getByLabelText('interview.wav playback') as HTMLAudioElement;
  const secondCue = await screen.findByRole('button', { name: /Second point/ });

  // Before metadata loads (readyState === 0), click queues seek until loadedmetadata fires.
  Object.defineProperty(player, 'readyState', { configurable: true, get: () => 0 });
  await user.click(secondCue);
  expect(player.currentTime).toBe(0);
  fireEvent(player, new Event('loadedmetadata'));
  expect(player.currentTime).toBe(12);
  expect(secondCue.getAttribute('aria-current')).toBe('true');

  // Once metadata is loaded, clicking seeks directly and timeupdate updates active highlight.
  Object.defineProperty(player, 'readyState', { configurable: true, get: () => 4 });
  const firstCue = screen.getByRole('button', { name: /First point/ });
  await user.click(firstCue);
  expect(player.currentTime).toBe(0);
  expect(firstCue.getAttribute('aria-current')).toBe('true');

  Object.defineProperty(player, 'currentTime', { configurable: true, writable: true, value: 15 });
  fireEvent(player, new Event('timeupdate'));
  await waitFor(() => expect(secondCue.getAttribute('aria-current')).toBe('true'));
});

it('navigates search hits with timestampMs into the media player after transcript loads', async () => {
  const navigation = createDocumentNavigationRuntime('tab-1');
  const transcriptApi = fakeTranscriptApi({
    status: 'ready',
    segments: [
      { startMs: 0, endMs: 15_000, text: 'Opening intro' },
      { startMs: 45_000, endMs: 62_000, text: 'Crucial budget decision' },
    ],
    modelPhase: 'ready',
  });
  navigation.requestSearch('tab-1', {
    caseSensitive: false,
    line: 2,
    occurrenceIndex: 0,
    query: 'budget',
    timestampMs: 45_000,
    wholeWord: false,
  });

  render(
    <MediaDocument
      active
      name="interview.wav"
      navigation={navigation}
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      tabId="tab-1"
      transcriptApi={transcriptApi}
    />,
  );

  const player = screen.getByLabelText('interview.wav playback') as HTMLAudioElement;
  Object.defineProperty(player, 'readyState', { configurable: true, get: () => 4 });

  await waitFor(() => expect(player.currentTime).toBe(45));
  const targetCue = screen.getByRole('button', { name: /Crucial budget decision/ });
  expect(targetCue.getAttribute('aria-current')).toBe('true');
  expect(navigation.store.getState().searchNotice).toBeNull();
  expect(navigation.store.getState().find).toMatchObject({
    available: true,
    total: 1,
    current: 1,
  });
  navigation.dispose();
});
