import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

function readyModelStatus(
  overrides: Partial<NonNullable<MediaTranscriptState['modelStatus']>> = {},
) {
  return {
    phase: 'ready' as const,
    downloadedBytes: 100,
    totalBytes: 100,
    error: null,
    ...overrides,
  };
}

function fakeTranscriptApi(
  initial: MediaTranscriptState,
  overrides: Partial<MediaTranscriptPort> = {},
): MediaTranscriptPort {
  return {
    load: vi.fn(async (): Promise<MediaTranscriptState> => initial),
    start: vi.fn(async (): Promise<MediaTranscriptState> => ({
      status: 'queued',
      modelStatus: readyModelStatus(),
    })),
    cancel: vi.fn(async () => undefined),
    downloadModel: vi.fn(async () => readyModelStatus()),
    saveAsMarkdown: vi.fn(async (source) => ({
      path: source.path.replace(/\.[^/.]+$/u, '.md'),
    })),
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

it('uses an audio player with custom playback, seek, speed, and mute controls for audio sources', async () => {
  const user = userEvent.setup();
  render(<MediaDocument active name="voice.wav" path="voice.wav" resource={resource} />);
  const player = screen.getByLabelText('voice.wav playback') as HTMLAudioElement;
  expect(player.tagName).toBe('AUDIO');

  Object.defineProperty(player, 'duration', { configurable: true, get: () => 24 });
  Object.defineProperty(player, 'readyState', { configurable: true, get: () => 4 });
  fireEvent(player, new Event('loadedmetadata'));

  const scrubber = screen.getByRole('slider', { name: 'Seek' }) as HTMLInputElement;
  expect(scrubber.disabled).toBe(false);
  fireEvent.change(scrubber, { target: { value: '12' } });
  expect(player.currentTime).toBe(12);

  await user.click(screen.getByRole('button', { name: 'Play' }));
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  fireEvent(player, new Event('play'));
  expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'Playback speed 1×' }));
  expect(player.playbackRate).toBe(1.25);
  expect(screen.getByRole('button', { name: 'Playback speed 1.25×' })).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'Mute' }));
  expect(player.muted).toBe(true);
  expect(screen.getByRole('button', { name: 'Unmute' })).toBeTruthy();
});

it('keeps transcription hidden for external file grants while enabling it for project compressed media', async () => {
  const transcriptApi = fakeTranscriptApi({ status: 'none', modelStatus: readyModelStatus() });
  const externalView = render(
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
  externalView.unmount();

  render(
    <MediaDocument
      active
      name="recording.mp3"
      path="calls/recording.mp3"
      resource={resource}
      source={{ folderPath: '/project/notes', path: 'calls/recording.mp3' }}
      transcriptApi={transcriptApi}
    />,
  );
  await waitFor(() => expect(transcriptApi.load).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button', { name: 'Transcribe' })).toBeTruthy();
});

it('displays audio decoder download and verification progress during compressed media transcription', async () => {
  const downloadingApi = fakeTranscriptApi({
    status: 'transcribing',
    progress: {
      phase: 'downloading-decoder',
      downloadedBytes: 512 * 1024,
      totalBytes: 1024 * 1024,
    },
    modelStatus: readyModelStatus(),
  });
  const view = render(
    <MediaDocument
      active
      name="meeting.m4a"
      path="calls/meeting.m4a"
      resource={resource}
      source={{ folderPath: '/project/notes', path: 'calls/meeting.m4a' }}
      transcriptApi={downloadingApi}
    />,
  );
  expect(await screen.findByText(/Downloading local audio decoder/i)).toBeTruthy();
  expect(screen.getByRole('progressbar', { name: 'Audio decoder download' })).toBeTruthy();
  view.unmount();

  const verifyingApi = fakeTranscriptApi({
    status: 'transcribing',
    progress: { phase: 'verifying-decoder', downloadedBytes: 1024, totalBytes: 1024 },
    modelStatus: readyModelStatus(),
  });
  render(
    <MediaDocument
      active
      name="meeting.m4a"
      path="calls/meeting.m4a"
      resource={resource}
      source={{ folderPath: '/project/notes', path: 'calls/meeting.m4a' }}
      transcriptApi={verifyingApi}
    />,
  );
  expect(await screen.findByText(/Verifying local audio decoder/i)).toBeTruthy();
});

it('prompts to download a missing voice model, renders download byte progress and errors, and enables Transcribe once ready', async () => {
  const user = userEvent.setup();
  let modelStatus: NonNullable<MediaTranscriptState['modelStatus']> = {
    phase: 'missing',
    downloadedBytes: 0,
    totalBytes: 766_000_000,
    error: null,
  };
  const transcriptApi = fakeTranscriptApi(
    { status: 'none', modelStatus },
    {
      load: vi.fn(async () => ({ status: 'none' as const, modelStatus })),
      downloadModel: vi.fn(async () => {
        modelStatus = {
          phase: 'downloading',
          downloadedBytes: 383_000_000,
          totalBytes: 766_000_000,
          error: null,
        };
        return modelStatus;
      }),
    },
  );
  const view = render(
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
  expect(await screen.findByText(/365\s*MB\s*\/\s*731\s*MB/i)).toBeTruthy();

  // Model download error surfaces actual message and Download button for retry.
  modelStatus = {
    phase: 'failed',
    downloadedBytes: 383_000_000,
    totalBytes: 766_000_000,
    error: 'Checksum mismatch',
  };
  view.unmount();
  const errorView = render(
    <MediaDocument
      active
      name="interview.wav"
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={transcriptApi}
    />,
  );
  expect(await screen.findByText('Checksum mismatch')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry model download' })).toBeTruthy();
  errorView.unmount();

  // Ready model unlocks Transcribe button.
  modelStatus = readyModelStatus();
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
  expect(await screen.findByRole('button', { name: 'Transcribe' })).toBeTruthy();
});

it('triggers transcription, displays yielded/progress states, polls without duplicate timers, and cancels cleanly', async () => {
  vi.useFakeTimers();
  try {
    let current: MediaTranscriptState = { status: 'none', modelStatus: readyModelStatus() };
    const loadMock = vi.fn(async () => current);
    const transcriptApi = fakeTranscriptApi(current, {
      load: loadMock,
      start: vi.fn(async () => {
        current = {
          status: 'transcribing',
          progress: { phase: 'transcribing', decodedMs: 15_000, durationMs: 60_000 },
          modelStatus: readyModelStatus(),
        };
        return current;
      }),
      cancel: vi.fn(async () => {
        current = { status: 'cancelled', modelStatus: readyModelStatus() };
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

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transcriptApi.start).toHaveBeenCalledWith(projectWav, expect.any(AbortSignal));
    expect(screen.getByText(/Transcribing locally \(00:15 \/ 01:00\)/)).toBeTruthy();
    const loadsBeforePoll = loadMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(loadMock.mock.calls.length).toBe(loadsBeforePoll + 1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transcriptApi.cancel).toHaveBeenCalledWith(projectWav, expect.any(AbortSignal));
    expect(screen.getByRole('button', { name: 'Transcribe' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('surfaces failures with Retry and paused status when Voice typing yields', async () => {
  const apiYielded = fakeTranscriptApi({
    status: 'yielded',
    progress: { phase: 'yielded' },
    modelStatus: readyModelStatus(),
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
    modelStatus: readyModelStatus(),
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
    modelStatus: readyModelStatus(),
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
    modelStatus: readyModelStatus(),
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

it('matches whole-word search on the first word of a transcript segment and recovers from transient poll failures', async () => {
  const navigation = createDocumentNavigationRuntime('tab-word');
  const readyApi = fakeTranscriptApi({
    status: 'ready',
    segments: [{ startMs: 42_000, endMs: 50_000, text: 'Crucial budget note' }],
    modelStatus: readyModelStatus(),
  });
  navigation.requestSearch('tab-word', {
    caseSensitive: false,
    line: 1,
    occurrenceIndex: 0,
    query: 'Crucial',
    timestampMs: 42_000,
    wholeWord: true,
  });

  const wordView = render(
    <MediaDocument
      active
      name="interview.wav"
      navigation={navigation}
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      tabId="tab-word"
      transcriptApi={readyApi}
    />,
  );
  await waitFor(() =>
    expect(navigation.store.getState().find).toMatchObject({
      available: true,
      total: 1,
      current: 1,
    }),
  );
  wordView.unmount();
  navigation.dispose();

  vi.useFakeTimers();
  try {
    let calls = 0;
    const recoveringApi = fakeTranscriptApi(
      {
        status: 'transcribing',
        progress: { phase: 'transcribing', decodedMs: 5_000, durationMs: 30_000 },
        modelStatus: readyModelStatus(),
      },
      {
        load: vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            return {
              status: 'transcribing' as const,
              progress: { phase: 'transcribing' as const, decodedMs: 5_000, durationMs: 30_000 },
              modelStatus: readyModelStatus(),
            };
          }
          if (calls === 2) {
            throw new Error('Temporary network hiccup');
          }
          return {
            status: 'ready' as const,
            segments: [{ startMs: 0, endMs: 3_000, text: 'Recovered transcript' }],
            modelStatus: readyModelStatus(),
          };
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
        transcriptApi={recoveringApi}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(screen.getByRole('alert').textContent).toContain('Temporary network hiccup');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText('Recovered transcript')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('saves a ready transcript as Markdown and navigates to the created note', async () => {
  const user = userEvent.setup();
  const onNavigate = vi.fn();
  const saveAsMarkdown = vi.fn(async () => ({ path: 'calls/interview.md' }));
  const transcriptApi = fakeTranscriptApi(
    {
      status: 'ready',
      segments: [{ startMs: 1_000, endMs: 4_000, text: 'Key takeaway.' }],
      modelStatus: readyModelStatus(),
    },
    { saveAsMarkdown },
  );

  render(
    <MediaDocument
      active
      name="interview.wav"
      onNavigate={onNavigate}
      path={projectWav.path}
      resource={resource}
      source={projectWav}
      transcriptApi={transcriptApi}
    />,
  );

  const saveButton = await screen.findByRole('button', { name: 'Save as .md' });
  await user.click(saveButton);

  expect(saveAsMarkdown).toHaveBeenCalledWith(projectWav, expect.any(AbortSignal));
  expect(onNavigate).toHaveBeenCalledWith({
    source: { folderPath: projectWav.folderPath, path: 'calls/interview.md' },
  });
});
