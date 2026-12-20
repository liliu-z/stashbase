/** Bounded, filename-free diagnostics and transport helpers for multipart file uploads. */
import { HTTP_REQUEST_ID_HEADER } from '@/protocols/http/request-diagnostics';

export interface UploadFileDescriptor {
  readonly name: string;
  readonly size: number;
  readonly type?: string | undefined;
}

export interface UploadFileSummary {
  readonly file_count: number;
  readonly total_bytes: number;
  readonly max_file_bytes: number;
  readonly zero_byte_files: number;
  readonly file_extensions: string[];
  readonly file_mime_types: string[];
}

export interface UploadReadProbe {
  readonly unreadable_files: number;
  readonly unreadable_error?: string;
}

const MAX_LIST_ITEMS = 10;
const MAX_EXTENSION_LENGTH = 32;
const MAX_MIME_LENGTH = 100;
const MAX_PROBE_FILES = 25;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_ERROR_LENGTH = 200;

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** Extracts only a lowercased extension token (never the file stem or path). */
function extensionToken(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '(none)';
  const ext = base.slice(dot).toLowerCase();
  return ext.length > MAX_EXTENSION_LENGTH ? ext.slice(0, MAX_EXTENSION_LENGTH) : ext;
}

function mimeToken(type: string | undefined): string {
  const normalized = (type ?? '').trim().toLowerCase();
  if (!normalized) return '(empty)';
  return normalized.length > MAX_MIME_LENGTH ? normalized.slice(0, MAX_MIME_LENGTH) : normalized;
}

function formatProbeError(error: unknown): string {
  if (error instanceof Error) {
    const raw = error.message ? `${error.name}: ${error.message}` : error.name;
    return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_LENGTH);
  }
  return String(error).replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_LENGTH) || 'Read failed';
}

async function readFirstByte(blob: Blob): Promise<void> {
  if (typeof blob.slice !== 'function') return;
  const head = blob.slice(0, 1);
  if (typeof head.arrayBuffer !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      head.arrayBuffer(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ProbeTimeout')), PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Summarizes a multipart upload batch without filenames or paths. */
export function summarizeUploadFiles(files: readonly UploadFileDescriptor[]): UploadFileSummary {
  let totalBytes = 0;
  let maxFileBytes = 0;
  let zeroByteFiles = 0;
  const extensions = new Set<string>();
  const mimeTypes = new Set<string>();

  for (const file of files) {
    const size = nonNegativeInt(file.size);
    totalBytes += size;
    if (size > maxFileBytes) maxFileBytes = size;
    if (size === 0) zeroByteFiles += 1;
    if (extensions.size < MAX_LIST_ITEMS) extensions.add(extensionToken(file.name));
    if (mimeTypes.size < MAX_LIST_ITEMS) mimeTypes.add(mimeToken(file.type));
  }

  return {
    file_count: files.length,
    total_bytes: totalBytes,
    max_file_bytes: maxFileBytes,
    zero_byte_files: zeroByteFiles,
    file_extensions: [...extensions],
    file_mime_types: [...mimeTypes],
  };
}

/** Runs only after a failed multipart fetch to distinguish an unreadable local
 *  File (folder, macOS bundle, cloud placeholder, moved file) from a transport
 *  failure against the local server. */
export async function probeUnreadableFiles(blobs: readonly Blob[]): Promise<UploadReadProbe> {
  let unreadableFiles = 0;
  let firstError: string | undefined;
  const sample = blobs.slice(0, MAX_PROBE_FILES);
  for (const blob of sample) {
    try {
      await readFirstByte(blob);
    } catch (error) {
      unreadableFiles += 1;
      if (firstError === undefined) firstError = formatProbeError(error);
    }
  }
  return {
    unreadable_files: unreadableFiles,
    ...(firstError !== undefined ? { unreadable_error: firstError } : {}),
  };
}

/** Request headers that correlate multipart uploads with host HTTP diagnostics
 *  without overriding FormData's generated Content-Type boundary. */
export function multipartRequestHeaders(requestId: string): Record<string, string> {
  return {
    [HTTP_REQUEST_ID_HEADER]: requestId,
    accept: 'application/json',
  };
}

export type MultipartFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type MultipartPostOutcome =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly response: Response;
      readonly startedAt: number;
    }
  | {
      readonly elapsedMs: number;
      readonly error: unknown;
      readonly ok: false;
      readonly probe: UploadReadProbe;
      readonly requestId: string;
    };

/** Posts a FormData payload with request-ID correlation and probes local files
 *  on network failure so callers can report bounded diagnostics without duplicating logic. */
export async function postMultipartForm(
  fetchRequest: MultipartFetch,
  target: RequestInfo | URL,
  form: FormData,
  blobs: readonly Blob[],
  signal?: AbortSignal,
): Promise<MultipartPostOutcome> {
  const requestId = crypto.randomUUID();
  const startedAt = performance.now();
  try {
    const response = await fetchRequest(target, {
      body: form,
      headers: multipartRequestHeaders(requestId),
      method: 'POST',
      ...(signal ? { signal } : {}),
    });
    return { ok: true, requestId, response, startedAt };
  } catch (error) {
    if (signal?.aborted) throw error;
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    const probe = await probeUnreadableFiles(blobs);
    return { elapsedMs, error, ok: false, probe, requestId };
  }
}
