/**
 * Coordinates live Voice typing with on-demand file transcription so the two
 * never load competing Parakeet worker processes simultaneously.
 *
 * Live dictation takes immediate priority: active file transcription jobs
 * release their speech worker and yield via `ConversionScheduler.yieldLane`
 * until dictation finishes or cancels.
 */
export interface SpeechCoordinator {
  isDictationActive(): boolean;
  whenDictationIdle(): Promise<void>;
  beginDictation(id: string): Promise<void>;
  endDictation(id: string): void;
  registerFileTranscription(preempt: () => Promise<void>): () => void;
  /** Release any warm idle Voice typing worker so file transcription never
   *  loads a second Parakeet model alongside an idle dictation worker. */
  releaseIdleDictation(): Promise<void>;
  registerIdleDictationRelease(release: () => Promise<void>): () => void;
}

export function createSpeechCoordinator(): SpeechCoordinator {
  const dictationOwners = new Set<string>();
  const idleWaiters = new Set<() => void>();
  const filePreemptions = new Map<symbol, () => Promise<void>>();
  const idleReleases = new Map<symbol, () => Promise<void>>();

  const notifyIdle = () => {
    if (dictationOwners.size > 0) return;
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve);
      resolve();
    }
  };

  return {
    isDictationActive: () => dictationOwners.size > 0,
    whenDictationIdle(): Promise<void> {
      if (dictationOwners.size === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.add(resolve);
      });
    },
    async beginDictation(id: string): Promise<void> {
      dictationOwners.add(id);
      const hooks = [...filePreemptions.values()];
      if (hooks.length > 0) {
        await Promise.allSettled(hooks.map((preempt) => preempt()));
      }
    },
    endDictation(id: string): void {
      if (!dictationOwners.delete(id)) return;
      notifyIdle();
    },
    registerFileTranscription(preempt: () => Promise<void>): () => void {
      const token = Symbol('file-transcription');
      filePreemptions.set(token, preempt);
      return () => {
        filePreemptions.delete(token);
      };
    },
    async releaseIdleDictation(): Promise<void> {
      if (dictationOwners.size > 0) return;
      const hooks = [...idleReleases.values()];
      if (hooks.length > 0) {
        await Promise.allSettled(hooks.map((release) => release()));
      }
    },
    registerIdleDictationRelease(release: () => Promise<void>): () => void {
      const token = Symbol('idle-dictation');
      idleReleases.set(token, release);
      return () => {
        idleReleases.delete(token);
      };
    },
  };
}
