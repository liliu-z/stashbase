export interface SpeechModelPart {
  url: string;
  sizeBytes: number;
  sha256: string;
}

export interface SpeechModelManifest {
  sizeBytes: number;
  sha256: string;
  parts: readonly SpeechModelPart[];
}

const revision = '843b1b175ace04f5a89d379c79e2518c0d065b25';
const base = `https://assets.stashbase.ai/speech/parakeet-unified-en-0.6b-gguf/${revision}`;

/** Immutable model data, independent of the desktop version. Never resolve main
 * or accept a renderer-supplied download URL/checksum at runtime. */
export const SPEECH_MODEL = {
  name: 'Parakeet Unified EN 0.6B Q8_0',
  revision,
  sizeBytes: 731357568,
  sha256: '4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795',
  parts: [
    {
      url: `${base}/part-001.bin`, sizeBytes: 268_435_456,
      sha256: '099dd7a300f1bd3e0f2396f8dbcc40318b75ebff55b53ca1a143532af011374a',
    },
    {
      url: `${base}/part-002.bin`, sizeBytes: 268_435_456,
      sha256: '0e7943c783821137d8059ef546ddef00418a6c1825e3fc3f85ec248051ce40c0',
    },
    {
      url: `${base}/part-003.bin`, sizeBytes: 194_486_656,
      sha256: '8d026fbfa40f0bf4d8dece730f3ba27899a96761a55dce69bfb95f3d433f73c3',
    },
  ],
} as const;

export const SPEECH_TRANSCRIBE_OPTIONS = { language: 'en', timestamps: 'none' } as const;
export const SPEECH_STREAM_OPTIONS = {
  ...SPEECH_TRANSCRIBE_OPTIONS, timestamps: 'token', commitPolicy: 'stable_prefix',
  family: { kind: 'parakeet_buffered', leftMs: 5600, chunkMs: 1040, rightMs: 1040 },
} as const;
export const SPEECH_SEGMENT_MAX_SAMPLES = 40 * 16000;
export const SPEECH_LEFT_CONTEXT_SAMPLES = 6 * 16000;
export const SPEECH_RIGHT_CONTEXT_SAMPLES = 2 * 16000;

export function speechPlatformSupported(platform = process.platform, arch = process.arch): boolean {
  return (platform === 'darwin' && (arch === 'arm64' || arch === 'x64'))
    || ((platform === 'linux' || platform === 'win32') && arch === 'x64');
}
