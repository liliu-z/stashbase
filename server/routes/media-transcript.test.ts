import '../__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { AUDIO_COMPLETE_MARKER } from '../audio-transcription.ts';
import { clearCurrentFolder, openProjectFolder, removeRecentAsync } from '../folder.ts';
import { mount as mountIndexing } from './indexing.ts';
import {
  formatTranscriptAsMarkdown,
  mount as mountMediaTranscript,
  parseTranscriptMarkdown,
  type MediaTranscriptRouteDeps,
} from './media-transcript.ts';

async function listen(app: express.Express): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('parseTranscriptMarkdown parses MM:SS and HH:MM:SS cues cleanly and ignores completion marker', () => {
  const segments = parseTranscriptMarkdown(
    `[00:02] Opening remark\ncontinuation words\n[01:05:10] Later section\n\n${AUDIO_COMPLETE_MARKER}\n`,
  );
  assert.deepEqual(segments, [
    { startMs: 2_000, endMs: 3_910_000, text: 'Opening remark continuation words' },
    { startMs: 3_910_000, endMs: 3_910_000, text: 'Later section' },
  ]);
});

test('GET /api/files/transcript and POST /api/files/transcribe expose lifecycle states safely', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-transcript-route-'));
  const noteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-note-'));
  const wavRel = 'calls/discovery.wav';
  const mp3Rel = 'calls/interview.mp3';
  const textRel = 'calls/notes.txt';
  const hiddenRel = '.private/secret.wav';
  for (const rel of [wavRel, mp3Rel, textRel, hiddenRel]) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'fixture');
  }
  await openProjectFolder(root);

  let modelStatus: {
    phase: 'missing' | 'ready' | 'downloading' | 'failed';
    downloadedBytes: number;
    totalBytes: number;
    error: string | null;
  } = { phase: 'missing', downloadedBytes: 0, totalBytes: 100, error: null };
  let supported = true;
  let pending = false;
  let taskPhase: 'queued' | 'running' | 'yielded' | null = null;
  let progress:
    | {
        phase: 'downloading-decoder' | 'verifying-decoder' | 'transcribing';
        decodedMs?: number;
        durationMs?: number;
        downloadedBytes?: number;
        totalBytes?: number;
      }
    | undefined;
  let readyPath: string | null = null;
  let stopped: { status: 'failed' | 'cancelled'; lastError?: string } | undefined;
  const startedCalls: string[] = [];

  const deps: MediaTranscriptRouteDeps = {
    model: {
      initialize: async () => undefined,
      status: () => ({ ...modelStatus }),
    },
    platformSupported: () => supported,
    isPending: () => pending,
    taskState: () => taskPhase,
    getProgress: () => progress,
    readyTranscriptPath: async () => readyPath,
    stoppedRecord: () => stopped as ReturnType<NonNullable<MediaTranscriptRouteDeps['stoppedRecord']>>,
    startTranscription: (abs) => {
      startedCalls.push(abs);
      pending = true;
      taskPhase = 'queued';
      return Promise.resolve();
    },
  };

  const app = express();
  app.use(express.json());
  mountIndexing(app);
  mountMediaTranscript(app, deps);
  const server = await listen(app);
  t.after(async () => {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(noteDir, { recursive: true, force: true });
  });

  const readJson = async (res: Response) => (await res.json()) as {
    status: string;
    modelStatus?: { phase: string; downloadedBytes: number; totalBytes: number; error: string | null };
    progress?: unknown;
    segments?: unknown[];
    error?: string;
  };
  const getTranscript = (rel: string) =>
    fetch(`${server.origin}/api/files/transcript?${new URLSearchParams({ folder: root, path: rel })}`);
  const postTranscribe = (rel: string, folder = root) =>
    fetch(`${server.origin}/api/files/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folder, path: rel }),
    });

  // Unsupported extension & hidden dir return unsupported status safely without erroring.
  assert.equal((await readJson(await getTranscript(textRel))).status, 'unsupported');
  assert.equal((await readJson(await getTranscript(hiddenRel))).status, 'unsupported');
  assert.equal((await getTranscript('missing.wav')).status, 404);
  // Compressed media such as MP3 is eligible for on-demand transcription.
  assert.equal((await readJson(await getTranscript(mp3Rel))).status, 'none');

  // Missing speech model reports none + full modelStatus and refuses POST with 409.
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'none',
    modelStatus: { phase: 'missing', downloadedBytes: 0, totalBytes: 100, error: null },
  });
  const missingModelPost = await postTranscribe(wavRel);
  assert.equal(missingModelPost.status, 409);

  // Downloading progress and errors surface via full modelStatus.
  modelStatus = { phase: 'downloading', downloadedBytes: 42, totalBytes: 100, error: null };
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'none',
    modelStatus: { phase: 'downloading', downloadedBytes: 42, totalBytes: 100, error: null },
  });
  modelStatus = { phase: 'failed', downloadedBytes: 42, totalBytes: 100, error: 'Network reset' };
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'none',
    modelStatus: { phase: 'failed', downloadedBytes: 42, totalBytes: 100, error: 'Network reset' },
  });

  // Ready model admits POST /api/files/transcribe and reflects active/yielded progress.
  modelStatus = { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null };
  const startedRes = await postTranscribe(wavRel);
  assert.equal(startedRes.status, 202);
  assert.equal(startedCalls.length, 1);
  assert.equal((await readJson(startedRes)).status, 'queued');

  taskPhase = 'running';
  progress = { phase: 'downloading-decoder', downloadedBytes: 512, totalBytes: 1024 };
  assert.deepEqual(await readJson(await getTranscript(mp3Rel)), {
    status: 'transcribing',
    progress: { phase: 'downloading-decoder', downloadedBytes: 512, totalBytes: 1024 },
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });

  progress = { phase: 'transcribing', decodedMs: 12_000, durationMs: 60_000 };
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'transcribing',
    progress: { phase: 'transcribing', decodedMs: 12_000, durationMs: 60_000 },
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });

  taskPhase = 'yielded';
  assert.equal((await readJson(await getTranscript(wavRel))).status, 'yielded');

  // Failed & cancelled states surface cleanly until ready transcript appears.
  pending = false;
  taskPhase = null;
  progress = undefined;
  stopped = { status: 'failed', lastError: 'Corrupt WAV header' };
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'failed',
    error: 'Corrupt WAV header',
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });

  stopped = { status: 'cancelled' };
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'cancelled',
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });

  // Ready transcript returns parsed timestamped segments.
  stopped = undefined;
  readyPath = path.join(noteDir, 'ready.md');
  fs.writeFileSync(readyPath, `[00:00] Hello team\n[00:14] Let's review\n\n${AUDIO_COMPLETE_MARKER}\n`);
  assert.deepEqual(await readJson(await getTranscript(wavRel)), {
    status: 'ready',
    segments: [
      { startMs: 0, endMs: 14_000, text: 'Hello team' },
      { startMs: 14_000, endMs: 14_000, text: "Let's review" },
    ],
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });

  // Unsupported platform & format refusals on POST.
  assert.equal((await postTranscribe(textRel)).status, 415);
  assert.equal((await postTranscribe(hiddenRel)).status, 400);
  supported = false;
  assert.equal((await readJson(await getTranscript(wavRel))).status, 'unsupported');
  assert.equal((await postTranscribe(wavRel)).status, 415);
});

test('persisted .wav transcripts and stopped states survive simulated restart', async (t) => {
  const { derivedNoteFor, flushDerivedManifestAsync, registerDerivedSource, deleteDerivedForSource } = await import('../derived-store.ts');
  const { clearRecord, markCancelled } = await import('../conversion-status.ts');
  const { closeStateDb } = await import('../state-db.ts');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-restart-'));
  const readyWavRel = 'calls/persisted.wav';
  const cancelledWavRel = 'calls/cancelled.wav';
  const readyWavAbs = path.join(root, readyWavRel);
  const cancelledWavAbs = path.join(root, cancelledWavRel);
  fs.mkdirSync(path.dirname(readyWavAbs), { recursive: true });
  fs.writeFileSync(readyWavAbs, 'RIFFwav1');
  fs.writeFileSync(cancelledWavAbs, 'RIFFwav2');
  fs.utimesSync(readyWavAbs, 100, 100);
  await openProjectFolder(root);

  registerDerivedSource(readyWavAbs);
  const readyNote = derivedNoteFor(readyWavAbs);
  fs.mkdirSync(path.dirname(readyNote), { recursive: true });
  fs.writeFileSync(readyNote, `[00:03] Persisted quote\n\n${AUDIO_COMPLETE_MARKER}\n`);
  fs.utimesSync(readyNote, 200, 200);
  await flushDerivedManifestAsync();

  markCancelled(cancelledWavAbs);
  // Simulate application restart by closing state.db before querying routes.
  closeStateDb();

  const app = express();
  app.use(express.json());
  mountIndexing(app);
  mountMediaTranscript(app, {
    model: {
      initialize: async () => undefined,
      status: () => ({ phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null }),
    },
    platformSupported: () => true,
  });
  const server = await listen(app);
  t.after(async () => {
    await server.close();
    deleteDerivedForSource(readyWavAbs);
    clearRecord(cancelledWavAbs);
    closeStateDb();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const readyRes = await fetch(`${server.origin}/api/files/transcript?${new URLSearchParams({ folder: root, path: readyWavRel })}`);
  assert.equal(readyRes.status, 200);
  assert.deepEqual(await readyRes.json(), {
    status: 'ready',
    segments: [{ startMs: 3_000, endMs: 3_000, text: 'Persisted quote' }],
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });

  const cancelledRes = await fetch(`${server.origin}/api/files/transcript?${new URLSearchParams({ folder: root, path: cancelledWavRel })}`);
  assert.equal(cancelledRes.status, 200);
  assert.deepEqual(await cancelledRes.json(), {
    status: 'cancelled',
    modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
  });
});

test('POST /api/files/transcript/save-markdown writes editable Markdown beside the recording without clobbering', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-save-md-'));
  const noteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-save-note-'));
  const mp3Rel = 'assets/voicemail-2214.mp3';
  const mp3Abs = path.join(root, mp3Rel);
  fs.mkdirSync(path.dirname(mp3Abs), { recursive: true });
  fs.writeFileSync(mp3Abs, 'fixture');

  const readyNote = path.join(noteDir, 'voicemail.md');
  fs.writeFileSync(
    readyNote,
    `[00:01] This is Lucas Weber.\n[00:06] I just weighed the chronometer.\n\n${AUDIO_COMPLETE_MARKER}\n`,
  );
  await openProjectFolder(root);

  let transcriptPath: string | null = null;
  const app = express();
  app.use(express.json());
  mountMediaTranscript(app, {
    readyTranscriptPath: async () => transcriptPath,
  });
  const server = await listen(app);
  t.after(async () => {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(noteDir, { recursive: true, force: true });
  });

  const saveMd = () =>
    fetch(`${server.origin}/api/files/transcript/save-markdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folder: root, path: mp3Rel }),
    });

  // Returns 409 before a ready transcript exists.
  const notReadyRes = await saveMd();
  assert.equal(notReadyRes.status, 409);

  // First save writes assets/voicemail-2214.md.
  transcriptPath = readyNote;
  const firstRes = await saveMd();
  assert.equal(firstRes.status, 201);
  assert.deepEqual(await firstRes.json(), { path: 'assets/voicemail-2214.md' });
  const expectedMarkdown = formatTranscriptAsMarkdown('voicemail-2214.mp3', [
    { startMs: 1_000, endMs: 6_000, text: 'This is Lucas Weber.' },
    { startMs: 6_000, endMs: 6_000, text: 'I just weighed the chronometer.' },
  ]);
  assert.equal(fs.readFileSync(path.join(root, 'assets/voicemail-2214.md'), 'utf8'), expectedMarkdown);

  // Repeating Save while the saved file is untouched reuses it without duplicating files.
  const repeatRes = await saveMd();
  assert.equal(repeatRes.status, 201);
  assert.deepEqual(await repeatRes.json(), { path: 'assets/voicemail-2214.md' });

  // Subsequent saves never clobber edited Markdown notes.
  fs.writeFileSync(path.join(root, 'assets/voicemail-2214.md'), '# My edited copy\n');
  const secondRes = await saveMd();
  assert.equal(secondRes.status, 201);
  assert.deepEqual(await secondRes.json(), { path: 'assets/voicemail-2214-transcript.md' });
  assert.equal(fs.readFileSync(path.join(root, 'assets/voicemail-2214.md'), 'utf8'), '# My edited copy\n');

  fs.writeFileSync(path.join(root, 'assets/voicemail-2214-transcript.md'), '# Another edited copy\n');
  const thirdRes = await saveMd();
  assert.equal(thirdRes.status, 201);
  assert.deepEqual(await thirdRes.json(), { path: 'assets/voicemail-2214-transcript-2.md' });
});
