/**
 * HTTP routes for explicit, on-demand audio/video transcript status and triggers.
 * Untranscribed files stay strictly out of background preparation; these routes
 * serve `MediaDocument` and expose no derived AppData paths.
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  mediaTranscribeRequestSchema,
  mediaTranscriptResponseSchema,
  mediaTranscriptSaveMarkdownResponseSchema,
  type TranscriptSegment,
} from '../../shared/protocols/http/media-transcript.ts';
import {
  AUDIO_COMPLETE_MARKER,
  getAudioTranscriptionProgress,
} from '../audio-transcription.ts';
import {
  getConversionTaskState,
  isConversionPending,
} from '../conversion.ts';
import {
  currentPreparedTextPathAsync,
  startOnDemandTranscription,
} from '../conversion-dispatch.ts';
import { stoppedConversion } from '../conversion-status.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { getCurrentFolder } from '../folder.ts';
import { isOnDemandDerivedSource } from '../format.ts';
import { sendError } from '../http.ts';
import { isRetrievalEligiblePath } from '../indexable.ts';
import { requireMemberFolderRoot, routeError } from '../project-file-access.ts';
import { writeProjectFile } from '../project-file-mutations.ts';
import { speechModel } from '../speech/index.ts';
import { speechPlatformSupported } from '../speech/model-manifest.ts';

const TRANSCRIPT_LINE_RE = /^\[(?:(\d+):)?(\d{2}):(\d{2})\]\s+(.+)$/u;

export function parseTranscriptMarkdown(markdown: string): TranscriptSegment[] {
  const rawCues: Array<{ startMs: number; text: string }> = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === AUDIO_COMPLETE_MARKER) continue;
    const match = TRANSCRIPT_LINE_RE.exec(trimmed);
    if (!match) {
      const previous = rawCues.at(-1);
      if (previous) {
        previous.text = `${previous.text} ${trimmed}`.trim();
      }
      continue;
    }
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const text = match[4]!.trim();
    if (!text) continue;
    rawCues.push({
      startMs: (hours * 3600 + minutes * 60 + seconds) * 1000,
      text,
    });
  }
  return rawCues.map((cue, index) => {
    const nextStart = rawCues[index + 1]?.startMs;
    return {
      startMs: cue.startMs,
      endMs: nextStart !== undefined && nextStart >= cue.startMs ? nextStart : cue.startMs,
      text: cue.text,
    };
  });
}

function parseFolderParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function requireRequestFolder(explicit?: string): Promise<{ folderRoot: string }> {
  if (explicit) {
    const root = await requireMemberFolderRoot(explicit);
    return { folderRoot: root };
  }
  const folderRoot = getCurrentFolder();
  if (!folderRoot) throw routeError('no folder open', 412, 'NO_FOLDER');
  return { folderRoot: filesystemPath.absolute(folderRoot) };
}

async function requireExistingFileInFolderAsync(folderRoot: string, rel: string): Promise<string> {
  let abs: string;
  try {
    abs = await filesystemPath.resolveUnderAsync(folderRoot, rel);
  } catch {
    throw routeError('path escapes folder', 400);
  }
  try {
    await fs.promises.access(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    throw routeError('file not found', 404);
  }
  try {
    abs = await filesystemPath.resolveUnderAsync(folderRoot, rel, { access: 'existing' });
  } catch {
    throw routeError('path escapes folder through symlink', 400);
  }
  const stat = await fs.promises.stat(abs);
  if (!stat.isFile()) throw routeError('file not found', 404);
  return abs;
}

function formatCueTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatTranscriptAsMarkdown(
  fileName: string,
  segments: readonly TranscriptSegment[],
): string {
  const lines = [`# ${fileName}`, ''];
  for (const segment of segments) {
    lines.push(`\`${formatCueTimestamp(segment.startMs)}\` ${segment.text}`, '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function transcriptMarkdownCandidates(relPath: string): string[] {
  const posix = relPath.replace(/\\/gu, '/');
  const dir = path.posix.dirname(posix);
  const base = path.posix.basename(posix);
  const ext = path.posix.extname(base);
  const stem = ext && base.length > ext.length ? base.slice(0, -ext.length) : base;
  const prefix = dir && dir !== '.' ? `${dir}/` : '';
  const candidates = [`${prefix}${stem}.md`, `${prefix}${stem}-transcript.md`];
  for (let i = 2; i <= 100; i += 1) {
    candidates.push(`${prefix}${stem}-transcript-${i}.md`);
  }
  return candidates;
}

export interface MediaTranscriptRouteDeps {
  model?: Pick<typeof speechModel, 'initialize' | 'status'>;
  platformSupported?: () => boolean;
  startTranscription?: typeof startOnDemandTranscription;
  isPending?: typeof isConversionPending;
  taskState?: typeof getConversionTaskState;
  getProgress?: typeof getAudioTranscriptionProgress;
  readyTranscriptPath?: typeof currentPreparedTextPathAsync;
  stoppedRecord?: typeof stoppedConversion;
  saveProjectFile?: typeof writeProjectFile;
}

export function mount(app: express.Express, deps: MediaTranscriptRouteDeps = {}): void {
  const model = deps.model ?? speechModel;
  const platformSupported = deps.platformSupported ?? speechPlatformSupported;
  const startTranscription = deps.startTranscription ?? startOnDemandTranscription;
  const isPending = deps.isPending ?? isConversionPending;
  const taskState = deps.taskState ?? getConversionTaskState;
  const getProgress = deps.getProgress ?? getAudioTranscriptionProgress;
  const readyTranscriptPath = deps.readyTranscriptPath ?? currentPreparedTextPathAsync;
  const stoppedRecord = deps.stoppedRecord ?? stoppedConversion;
  const saveProjectFile = deps.saveProjectFile ?? writeProjectFile;

  app.get('/api/files/transcript', async (req, res) => {
    try {
      const rel = typeof req.query.path === 'string' ? req.query.path : '';
      if (!rel.trim()) throw routeError('path required', 400);
      const { folderRoot } = await requireRequestFolder(parseFolderParam(req.query.folder));
      const abs = await requireExistingFileInFolderAsync(folderRoot, rel);

      if (!isRetrievalEligiblePath(rel)) {
        res.json(mediaTranscriptResponseSchema.parse({
          status: 'unsupported',
          error: 'Recordings in hidden or excluded directories cannot be transcribed.',
        }));
        return;
      }
      if (!isOnDemandDerivedSource(rel)) {
        res.json(mediaTranscriptResponseSchema.parse({
          status: 'unsupported',
          error: 'On-demand transcription is not supported for this file format.',
        }));
        return;
      }
      if (!platformSupported()) {
        res.json(mediaTranscriptResponseSchema.parse({
          status: 'unsupported',
          error: 'Local transcription is unavailable on this operating system or processor.',
        }));
        return;
      }

      await model.initialize();
      const modelStatus = model.status();
      const sourcePath = filesystemPath.absolute(abs);

      if (isPending(sourcePath)) {
        const state = taskState(sourcePath);
        const status = state === 'yielded' ? 'yielded' : state === 'queued' ? 'queued' : 'transcribing';
        const progress = getProgress(sourcePath);
        const progressPhase = status === 'transcribing' ? (progress?.phase ?? 'transcribing') : status;
        res.json(mediaTranscriptResponseSchema.parse({
          status,
          progress: {
            phase: progressPhase,
            ...(progress?.decodedMs !== undefined ? { decodedMs: progress.decodedMs } : {}),
            ...(progress?.durationMs !== undefined ? { durationMs: progress.durationMs } : {}),
            ...(progress?.downloadedBytes !== undefined ? { downloadedBytes: progress.downloadedBytes } : {}),
            ...(progress?.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
          },
          modelStatus,
        }));
        return;
      }

      const derivedAbs = await readyTranscriptPath(abs, rel);
      if (derivedAbs) {
        try {
          const raw = await fs.promises.readFile(derivedAbs, 'utf8');
          const segments = parseTranscriptMarkdown(raw);
          res.json(mediaTranscriptResponseSchema.parse({
            status: 'ready',
            segments,
            modelStatus,
          }));
          return;
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        }
      }

      const stopped = stoppedRecord(sourcePath);
      if (stopped?.status === 'failed') {
        res.json(mediaTranscriptResponseSchema.parse({
          status: 'failed',
          error: (stopped.lastError || 'Transcription failed.').slice(0, 1000),
          modelStatus,
        }));
        return;
      }
      if (stopped?.status === 'cancelled') {
        res.json(mediaTranscriptResponseSchema.parse({
          status: 'cancelled',
          modelStatus,
        }));
        return;
      }

      res.json(mediaTranscriptResponseSchema.parse({
        status: 'none',
        modelStatus,
      }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/files/transcribe', async (req, res) => {
    try {
      const parsed = mediaTranscribeRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw routeError('Specify a valid project folder and file path to transcribe.', 400);
      }
      const { folder, path: rel } = parsed.data;
      if (!isRetrievalEligiblePath(rel)) {
        throw routeError('Recordings in hidden or excluded directories cannot be transcribed.', 400, 'PATH_NOT_PREPARABLE');
      }
      const folderRoot = await requireMemberFolderRoot(folder);
      const abs = await requireExistingFileInFolderAsync(folderRoot, rel);

      if (!isOnDemandDerivedSource(rel)) {
        throw routeError('On-demand transcription is not supported for this file format.', 415, 'UNSUPPORTED_FORMAT');
      }
      if (!platformSupported()) {
        throw routeError('Local transcription is unavailable on this operating system or processor.', 415, 'UNSUPPORTED_PLATFORM');
      }

      await model.initialize();
      const modelStatus = model.status();
      if (modelStatus.phase !== 'ready') {
        throw routeError('Download the local voice model before transcribing recordings.', 409, 'SPEECH_MODEL_NOT_READY');
      }

      const promise = startTranscription(abs, rel);
      if (!promise) {
        throw routeError('On-demand transcription is not supported for this file format.', 415, 'UNSUPPORTED_FORMAT');
      }
      promise.catch(() => undefined);

      const sourcePath = filesystemPath.absolute(abs);
      const state = taskState(sourcePath);
      const phase = state === 'yielded' ? 'yielded' : state === 'running' ? 'transcribing' : 'queued';
      const progress = getProgress(sourcePath);
      res.status(202).json(mediaTranscriptResponseSchema.parse({
        status: phase,
        progress: {
          phase,
          ...(progress ? { decodedMs: progress.decodedMs, durationMs: progress.durationMs } : {}),
        },
        modelStatus,
      }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/files/transcript/save-markdown', async (req, res) => {
    try {
      const parsed = mediaTranscribeRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw routeError('Specify a valid project folder and file path to save.', 400);
      }
      const { folder, path: rel } = parsed.data;
      if (!isRetrievalEligiblePath(rel)) {
        throw routeError('Recordings in hidden or excluded directories cannot be saved as transcripts.', 400, 'PATH_NOT_PREPARABLE');
      }
      const folderRoot = await requireMemberFolderRoot(folder);
      const abs = await requireExistingFileInFolderAsync(folderRoot, rel);

      if (!isOnDemandDerivedSource(rel)) {
        throw routeError('On-demand transcription is not supported for this file format.', 415, 'UNSUPPORTED_FORMAT');
      }

      const derivedAbs = await readyTranscriptPath(abs, rel);
      if (!derivedAbs) {
        throw routeError('Transcript is not ready to save yet.', 409, 'TRANSCRIPT_NOT_READY');
      }

      let raw: string;
      try {
        raw = await fs.promises.readFile(derivedAbs, 'utf8');
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw routeError('Transcript is not ready to save yet.', 409, 'TRANSCRIPT_NOT_READY');
        }
        throw err;
      }

      const segments = parseTranscriptMarkdown(raw);
      if (segments.length === 0) {
        throw routeError('No timestamped speech segments are available to save.', 409, 'TRANSCRIPT_EMPTY');
      }

      const fileName = path.posix.basename(rel.replace(/\\/gu, '/'));
      const markdown = formatTranscriptAsMarkdown(fileName, segments);

      let savedRel: string | null = null;
      for (const candidateRel of transcriptMarkdownCandidates(rel)) {
        const targetAbs = path.join(folderRoot, ...candidateRel.split('/'));
        try {
          await saveProjectFile(targetAbs, markdown);
          savedRel = candidateRel;
          break;
        } catch (err: unknown) {
          if ((err as { code?: unknown })?.code === 'FILE_EXISTS') continue;
          throw err;
        }
      }

      if (!savedRel) {
        throw routeError('Could not choose a free Markdown filename beside this recording.', 409, 'FILE_EXISTS');
      }

      res.status(201).json(mediaTranscriptSaveMarkdownResponseSchema.parse({ path: savedRel }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });
}
