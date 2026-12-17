import { nativeImage } from "electron";

import {
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  type DocumentExportFailureKind,
  type DocumentExportRequest,
} from "../../shared/protocols/electron/document-export.ts";

import {
  children,
  definitions,
  imageUrls,
  nodeUrl,
  type MarkdownNode,
} from "../../shared/markdown-export.ts";

export interface ExportImage {
  data: Buffer;
  width: number;
  height: number;
}

export class DocumentExportImageError extends Error {
  constructor(
    readonly kind: Extract<
      DocumentExportFailureKind,
      "image-invalid" | "image-missing" | "image-too-large" | "image-unsupported"
    >,
  ) {
    super(kind);
    this.name = "DocumentExportImageError";
  }
}

function jpegDimensions(data: Buffer) {
  let offset = 2;

  const frames = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
    0xcf,
  ]);

  while (offset < data.length) {
    if (data[offset++] !== 0xff) return null;

    while (data[offset] === 0xff) offset++;

    const marker = data[offset++];

    if (
      marker === undefined ||
      marker === 0xda ||
      marker === 0xd9 ||
      offset + 2 > data.length
    )
      return null;

    const length = data.readUInt16BE(offset);

    if (length < 2 || offset + length > data.length) return null;

    if (frames.has(marker) && length >= 8) {
      return {
        height: data.readUInt16BE(offset + 3),
        width: data.readUInt16BE(offset + 5),
      };
    }

    offset += length;
  }

  return null;
}

export function prepareImages(
  root: MarkdownNode,
  supplied: DocumentExportRequest["images"],
): Map<string, ExportImage> {
  const expected = new Set(imageUrls(root));
  const result = new Map<string, ExportImage>();

  let inputSize = 0;
  let outputSize = 0;

  for (const item of supplied) {
    if (!expected.has(item.url) || result.has(item.url)) {
      throw new DocumentExportImageError("image-invalid");
    }

    const data = Buffer.from(item.base64, "base64");
    inputSize += data.length;

    if (data.length > MAX_IMAGE_BYTES || inputSize > MAX_TOTAL_IMAGE_BYTES) {
      throw new DocumentExportImageError("image-too-large");
    }

    const png = data
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const jpeg = data[0] === 255 && data[1] === 216 && data[2] === 255;

    if (!png && !jpeg) {
      throw new DocumentExportImageError("image-unsupported");
    }

    const dimensions = png
      ? data.length >= 24
        ? {
            width: data.readUInt32BE(16),
            height: data.readUInt32BE(20),
          }
        : null
      : jpegDimensions(data);

    if (
      !dimensions ||
      !dimensions.width ||
      !dimensions.height ||
      dimensions.width * dimensions.height > 20_000_000
    ) {
      throw new DocumentExportImageError("image-invalid");
    }

    const image = nativeImage.createFromBuffer(data);

    if (image.isEmpty()) {
      throw new DocumentExportImageError("image-invalid");
    }

    const { width, height } = image.getSize();

    if (!width || !height || width * height > 20_000_000) {
      throw new DocumentExportImageError("image-too-large");
    }

    const scale = Math.min(1, 1600 / width, 1600 / height);

    const resized =
      scale < 1
        ? image.resize({
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale)),
          })
        : image;

    const bytes = resized.toPNG();

    outputSize += bytes.length;

    if (outputSize > MAX_TOTAL_IMAGE_BYTES) {
      throw new DocumentExportImageError("image-too-large");
    }

    result.set(item.url, {
      data: bytes,
      ...resized.getSize(),
    });
  }

  if ([...expected].some((url) => !result.has(url))) {
    throw new DocumentExportImageError("image-missing");
  }

  const refs = definitions(root);
  let embeddedSize = 0;

  function check(node: MarkdownNode) {
    if (node.type === "image" || node.type === "imageReference") {
      embeddedSize += result.get(nodeUrl(node, refs))?.data.length ?? 0;

      if (embeddedSize > MAX_TOTAL_IMAGE_BYTES) {
        throw new DocumentExportImageError("image-too-large");
      }
    }

    children(node).forEach(check);
  }

  check(root);

  return result;
}
