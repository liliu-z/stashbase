import os from 'node:os';
import path from 'node:path';
import { readAppConfigStrict, writeAppConfigStrict } from '../app-config.ts';
import { appDataRoot } from '../local-data.ts';
import { createSpeechCoordinator } from './coordinator.ts';
import { createFfmpegRuntime } from './ffmpeg-runtime.ts';
import { createSpeechModel } from './model.ts';
import { createSpeechService } from './service.ts';

const root = path.join(os.homedir(), '.stashbase', 'speech');
export const speechCoordinator = createSpeechCoordinator();
export const ffmpegRuntime = createFfmpegRuntime({
  root: path.join(appDataRoot(), 'ext', 'ff'),
});
export const speechModel = createSpeechModel({
  root: path.join(root, 'models'),
  paused: () => readAppConfigStrict().voiceTypingDownloadPaused === true,
  setPaused(value) {
    const config = readAppConfigStrict();
    config.voiceTypingDownloadPaused = value;
    writeAppConfigStrict(config);
  },
});
export const speechService = createSpeechService({
  root: path.join(root, 'recordings'),
  modelPath: speechModel.path,
  coordinator: speechCoordinator,
});

export async function startSpeechPreparation(): Promise<void> {
  await speechService.initialize();
  // Inspect local disk for an already-installed offline model without starting
  // a 731 MB network transfer until the user explicitly enables voice typing.
  await speechModel.initialize();
}

export async function closeSpeech(): Promise<void> {
  await Promise.allSettled([speechModel.close(), speechService.close(), ffmpegRuntime.close()]);
}
