/// <reference lib="webworker" />

import { decodeHeicToRgba } from 'heic2any-lite';

import {
  applyExifOrientation,
  classifyHeicDecodeFailure,
  inspectHeicContainer,
  MAX_HEIC_DIMENSION,
  MAX_HEIC_PIXELS,
  type HeicFailureKind,
} from './heic-container';

type HeicWorkerRequest = { arrayBuffer: ArrayBuffer };

type HeicWorkerResponse =
  | { ok: true; kind: 'blob'; blob: Blob }
  | { ok: true; kind: 'rgba'; width: number; height: number; buffer: ArrayBuffer }
  | { ok: false; failureKind: HeicFailureKind; detail: string };

declare const self: DedicatedWorkerGlobalScope;

async function decodeHeic(arrayBuffer: ArrayBuffer): Promise<HeicWorkerResponse> {
  const bytes = new Uint8Array(arrayBuffer);
  const inspection = inspectHeicContainer(bytes);
  if (inspection.status === 'error') {
    return { ok: false, failureKind: inspection.kind, detail: inspection.reason };
  }

  let primary: { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } | undefined;
  try {
    const decoded = await decodeHeicToRgba(bytes, { yieldBetweenTiles: false });
    primary = decoded[0];
  } catch (cause: unknown) {
    return {
      ok: false,
      failureKind: classifyHeicDecodeFailure(cause, inspection),
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }

  if (!primary || primary.width <= 0 || primary.height <= 0) {
    return { ok: false, failureKind: 'corrupt', detail: 'HEIC decoded no image frames' };
  }
  if (
    primary.width > MAX_HEIC_DIMENSION ||
    primary.height > MAX_HEIC_DIMENSION ||
    primary.width * primary.height > MAX_HEIC_PIXELS
  ) {
    return {
      ok: false,
      failureKind: 'oversized',
      detail: `decoded image ${primary.width}x${primary.height} exceeds preview limit`,
    };
  }

  const oriented =
    !inspection.hasContainerTransform &&
    inspection.exifOrientation !== null &&
    inspection.exifOrientation > 1
      ? applyExifOrientation(
          primary.width,
          primary.height,
          primary.data,
          inspection.exifOrientation,
        )
      : primary;

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(oriented.width, oriented.height);
    const context = canvas.getContext('2d');
    if (context) {
      context.putImageData(new ImageData(oriented.data, oriented.width, oriented.height), 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      return { ok: true, kind: 'blob', blob };
    }
  }

  return {
    ok: true,
    kind: 'rgba',
    width: oriented.width,
    height: oriented.height,
    buffer: oriented.data.buffer,
  };
}

self.addEventListener('message', (event: MessageEvent<HeicWorkerRequest>) => {
  void decodeHeic(event.data.arrayBuffer)
    .then((result) => {
      const transfer = result.ok && result.kind === 'rgba' ? [result.buffer] : [];
      self.postMessage(result satisfies HeicWorkerResponse, transfer);
    })
    .catch((cause: unknown) => {
      self.postMessage(
        {
          ok: false,
          failureKind: classifyHeicDecodeFailure(cause),
          detail: cause instanceof Error ? cause.message : String(cause),
        } satisfies HeicWorkerResponse,
        [],
      );
    });
});
