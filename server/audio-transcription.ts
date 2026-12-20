/**
 * On-demand audio/video -> timestamped Markdown transcription spec.
 *
 * Unlike PDF and DOCX, audio/video sources never enter automatic background
 * preparation (`interactive: false` and `preparation: 'on-demand'`). Users
 * trigger transcription explicitly; completed transcripts live in
 * `derived.nosync/` for keyword search and `read_file`.
 */
import { rmSync, statSync } from 'node:fs';
import type { ConversionSpec } from './conversion.ts';
import { derivedNoteFor } from './derived-store.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isOnDemandDerivedSource } from './format.ts';
import { hasNoExtractableText } from './indexable.ts';
import { speechCoordinator, speechModel } from './speech/index.ts';
import { speechPlatformSupported } from './speech/model-manifest.ts';
import {
  AUDIO_COMPLETE_MARKER,
  transcribeAudioFile,
  type TranscribeAudioProgress,
} from './speech/transcribe-file.ts';

export { AUDIO_COMPLETE_MARKER };

const audioProgressBySource = new Map<string, TranscribeAudioProgress>();

export function getAudioTranscriptionProgress(sourceAbs: string): TranscribeAudioProgress | undefined {
  return audioProgressBySource.get(filesystemPath.identity(filesystemPath.absolute(sourceAbs)));
}

function estimateAudioCost(absPath: string): number {
  try {
    return Math.max(1, Math.ceil(statSync(absPath).size / 1024));
  } catch {
    return 1000;
  }
}

async function convertAudio(
  absPath: string,
  _onProgress?: unknown,
  signal?: AbortSignal,
  yieldLane?: Parameters<ConversionSpec['convert']>[3],
): Promise<{ notePath: string }> {
  if (!speechPlatformSupported()) {
    throw new Error('Local transcription is unavailable on this operating system or processor.');
  }
  await speechModel.initialize();
  const modelPath = speechModel.path();
  if (!modelPath) {
    throw new Error('Speech model is not ready. Download the voice model in Settings → General → Voice typing.');
  }

  const key = filesystemPath.identity(filesystemPath.absolute(absPath));
  const notePath = derivedNoteFor(absPath);
  try {
    const result = await transcribeAudioFile({
      absPath,
      notePath,
      modelPath,
      coordinator: speechCoordinator,
      signal,
      yieldLane,
      onProgress: (progress) => {
        audioProgressBySource.set(key, progress);
      },
    });
    return { notePath: result.notePath };
  } finally {
    audioProgressBySource.delete(key);
  }
}

export const AUDIO_TRANSCRIPTION_SPEC: ConversionSpec = {
  kind: 'audio_transcribe',
  lane: 'heavy',
  cost: 0,
  estimateCost: estimateAudioCost,
  matches: isOnDemandDerivedSource,
  derivedNote: derivedNoteFor,
  completeMarker: { text: AUDIO_COMPLETE_MARKER, tailBytes: 2048 },
  derivedReady: (_absPath, notePath) => !hasNoExtractableText(notePath),
  validatePrepared: async (bytes) => {
    const text = bytes.toString('utf8').replace(AUDIO_COMPLETE_MARKER, '').trim();
    return text.length > 0;
  },
  interactive: false,
  convert: convertAudio,
  cleanupDerived: (absPath) => {
    rmSync(derivedNoteFor(absPath), { force: true });
    rmSync(`${derivedNoteFor(absPath)}.partial`, { force: true });
  },
};
