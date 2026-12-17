import { decodeHeicToRgba } from 'heic2any-lite';
import { describe, expect, it } from 'vite-plus/test';

import {
  applyExifOrientation,
  classifyHeicDecodeFailure,
  inspectHeicContainer,
  MAX_HEIC_FILE_BYTES,
} from './heic-container';

function u16be(v: number): number[] {
  return [(v >> 8) & 0xff, v & 0xff];
}

function u32be(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function str(value: string): number[] {
  return Array.from(value, (char) => char.charCodeAt(0));
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  out.set(u32be(out.length), 0);
  out.set(str(type), 4);
  out.set(payload, 8);
  return out;
}

function fullbox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
  const merged = new Uint8Array(4 + payload.length);
  merged[0] = version;
  merged[1] = (flags >> 16) & 0xff;
  merged[2] = (flags >> 8) & 0xff;
  merged[3] = flags & 0xff;
  merged.set(payload, 4);
  return box(type, merged);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function exifPayload(orientation: number, bigEndian = false): Uint8Array {
  const prefix = [0, 0, 0, 6, ...str('Exif'), 0, 0];
  const header = bigEndian
    ? [0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]
    : [0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00];
  const count = bigEndian ? [0x00, 0x01] : [0x01, 0x00];
  const tag = bigEndian
    ? [
        0x01,
        0x12,
        0x00,
        0x03,
        0x00,
        0x00,
        0x00,
        0x01,
        (orientation >> 8) & 0xff,
        orientation & 0xff,
        0x00,
        0x00,
      ]
    : [0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, orientation & 0xff, 0x00, 0x00, 0x00];
  return new Uint8Array([...prefix, ...header, ...count, ...tag]);
}

function buildHeicContainer({
  itemType = 'hvc1',
  width = 1600,
  height = 1200,
  includeHvcC = true,
  irotAngle = null as number | null,
  exif = null as Uint8Array | null,
} = {}): Uint8Array {
  const ftyp = box(
    'ftyp',
    new Uint8Array([...str('heic'), ...u32be(0), ...str('heic'), ...str('mif1')]),
  );
  const hdlr = fullbox(
    'hdlr',
    0,
    0,
    new Uint8Array([...u32be(0), ...str('pict'), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  );
  const pitm = fullbox('pitm', 0, 0, new Uint8Array(u16be(1)));

  const infeItems = [
    fullbox('infe', 2, 0, new Uint8Array([...u16be(1), ...u16be(0), ...str(itemType), 0])),
  ];
  if (exif) {
    infeItems.push(
      fullbox('infe', 2, 1, new Uint8Array([...u16be(2), ...u16be(0), ...str('Exif'), 0])),
    );
  }
  const iinf = fullbox(
    'iinf',
    0,
    0,
    concatBytes([new Uint8Array(u16be(infeItems.length)), ...infeItems]),
  );

  const props: Uint8Array[] = [];
  const assoc: number[] = [];
  if (includeHvcC) {
    props.push(box('hvcC', new Uint8Array(23)));
    assoc.push(props.length);
  }
  props.push(fullbox('ispe', 0, 0, new Uint8Array([...u32be(width), ...u32be(height)])));
  assoc.push(props.length);
  if (irotAngle !== null) {
    props.push(box('irot', new Uint8Array([irotAngle & 3])));
    assoc.push(props.length);
  }
  const ipco = box('ipco', concatBytes(props));
  const ipma = fullbox(
    'ipma',
    0,
    0,
    new Uint8Array([...u32be(1), ...u16be(1), assoc.length, ...assoc]),
  );
  const iprp = box('iprp', concatBytes([ipco, ipma]));

  const metaChildren = [hdlr, pitm, iinf, iprp];
  if (exif) {
    const cdsc = box('cdsc', new Uint8Array([...u16be(2), ...u16be(1), ...u16be(1)]));
    const iref = fullbox('iref', 0, 0, cdsc);
    const idat = box('idat', exif);
    const iloc = fullbox(
      'iloc',
      1,
      0,
      new Uint8Array([
        0x44,
        0x00,
        ...u16be(1),
        ...u16be(2),
        0x00,
        0x01,
        ...u16be(0),
        ...u16be(1),
        ...u32be(0),
        ...u32be(exif.length),
      ]),
    );
    metaChildren.push(iref, iloc, idat);
  }
  const meta = fullbox('meta', 0, 0, concatBytes(metaChildren));
  return concatBytes([ftyp, meta]);
}

describe('heic container inspection', () => {
  it('accepts valid HEVC HEIC containers and extracts EXIF orientation only without container rotation', () => {
    const plain = inspectHeicContainer(buildHeicContainer());
    expect(plain).toEqual({ status: 'ok', hasContainerTransform: false, exifOrientation: null });

    const rotatedByContainer = inspectHeicContainer(
      buildHeicContainer({ irotAngle: 3, exif: exifPayload(6) }),
    );
    expect(rotatedByContainer).toEqual({
      status: 'ok',
      hasContainerTransform: true,
      exifOrientation: 6,
    });

    const exifOnlyLe = inspectHeicContainer(buildHeicContainer({ exif: exifPayload(6, false) }));
    expect(exifOnlyLe).toEqual({
      status: 'ok',
      hasContainerTransform: false,
      exifOrientation: 6,
    });

    const exifOnlyBe = inspectHeicContainer(buildHeicContainer({ exif: exifPayload(8, true) }));
    expect(exifOnlyBe).toEqual({
      status: 'ok',
      hasContainerTransform: false,
      exifOrientation: 8,
    });
  });

  it('rejects oversized byte sizes and pixel dimensions before decoding', () => {
    const tooWide = inspectHeicContainer(buildHeicContainer({ width: 20_000, height: 1000 }));
    expect(tooWide).toMatchObject({ status: 'error', kind: 'oversized' });

    const tooManyPixels = inspectHeicContainer(buildHeicContainer({ width: 9000, height: 9000 }));
    expect(tooManyPixels).toMatchObject({ status: 'error', kind: 'oversized' });

    const giant = new Uint8Array(MAX_HEIC_FILE_BYTES + 1);
    expect(inspectHeicContainer(giant)).toMatchObject({ status: 'error', kind: 'oversized' });
  });

  it('distinguishes missing codecs from corrupt files', () => {
    const avifItem = inspectHeicContainer(
      buildHeicContainer({ itemType: 'av01', includeHvcC: false }),
    );
    expect(avifItem).toMatchObject({ status: 'error', kind: 'missing-codec' });

    const missingHvcC = inspectHeicContainer(buildHeicContainer({ includeHvcC: false }));
    expect(missingHvcC).toMatchObject({ status: 'error', kind: 'missing-codec' });

    const corruptBytes = inspectHeicContainer(new Uint8Array(32).fill(0x41));
    expect(corruptBytes).toMatchObject({ status: 'error', kind: 'corrupt' });

    expect(
      classifyHeicDecodeFailure(new Error('unsupported HEVC feature: inter-coded slices')),
    ).toBe('missing-codec');
    expect(classifyHeicDecodeFailure(new Error('truncated NAL unit'))).toBe('corrupt');
  });
});

describe('applyExifOrientation', () => {
  it('rotates 90 degrees clockwise for EXIF orientation 6', () => {
    // 2x1 pixels: [Red, Blue] -> rotated 90 CW becomes 1x2: [Red (top), Blue (bottom)]
    const data = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]);
    const rotated = applyExifOrientation(2, 1, data, 6);
    expect(rotated.width).toBe(1);
    expect(rotated.height).toBe(2);
    expect(Array.from(rotated.data)).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
  });

  it('rotates 180 degrees for EXIF orientation 3', () => {
    const data = new Uint8ClampedArray([10, 0, 0, 255, 20, 0, 0, 255]);
    const rotated = applyExifOrientation(2, 1, data, 3);
    expect(rotated.width).toBe(2);
    expect(rotated.height).toBe(1);
    expect(Array.from(rotated.data)).toEqual([20, 0, 0, 255, 10, 0, 0, 255]);
  });

  it('decodes a real minimal HEVC bitstream in pure JS and applies container rotation cleanly', async () => {
    // Minimal 16x16 red HEVC Annex B bitstream generated with libx265 (VPS/SPS/PPS/IDR)
    const vps = Uint8Array.from([
      64, 1, 12, 1, 255, 255, 1, 96, 0, 0, 3, 0, 144, 0, 0, 3, 0, 0, 3, 0, 30, 149, 152, 9,
    ]);
    const sps = Uint8Array.from([
      66, 1, 1, 1, 96, 0, 0, 3, 0, 144, 0, 0, 3, 0, 0, 3, 0, 30, 160, 136, 69, 150, 86, 106, 188,
      175, 1, 104, 8, 0, 0, 3, 0, 8, 0, 0, 3, 0, 200, 64,
    ]);
    const pps = Uint8Array.from([68, 1, 193, 115, 208, 137]);
    const idr = Uint8Array.from([
      40, 1, 175, 29, 128, 240, 14, 8, 255, 137, 121, 247, 234, 22, 88, 120,
    ]);
    // Wrap VPS/SPS/PPS in hvcC + IDR length-prefixed in mdat
    const hvcC = box(
      'hvcC',
      new Uint8Array([
        1,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        3,
        3,
        0x80 | 32,
        ...u16be(1),
        ...u16be(vps.length),
        ...vps,
        0x80 | 33,
        ...u16be(1),
        ...u16be(sps.length),
        ...sps,
        0x80 | 34,
        ...u16be(1),
        ...u16be(pps.length),
        ...pps,
      ]),
    );
    const ftyp = box(
      'ftyp',
      new Uint8Array([...str('heic'), ...u32be(0), ...str('heic'), ...str('mif1')]),
    );
    const hdlr = fullbox(
      'hdlr',
      0,
      0,
      new Uint8Array([...u32be(0), ...str('pict'), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    );
    const pitm = fullbox('pitm', 0, 0, new Uint8Array(u16be(1)));
    const iinf = fullbox(
      'iinf',
      0,
      0,
      concatBytes([
        new Uint8Array(u16be(1)),
        fullbox('infe', 2, 0, new Uint8Array([...u16be(1), ...u16be(0), ...str('hvc1'), 0])),
      ]),
    );
    const ispe = fullbox('ispe', 0, 0, new Uint8Array([...u32be(16), ...u32be(16)]));
    const irot = box('irot', new Uint8Array([3]));
    const ipco = box('ipco', concatBytes([hvcC, ispe, irot]));
    const ipma = fullbox('ipma', 0, 0, new Uint8Array([...u32be(1), ...u16be(1), 3, 1, 2, 3]));
    const iprp = box('iprp', concatBytes([ipco, ipma]));
    const mdatPayload = concatBytes([new Uint8Array(u32be(idr.length)), idr]);
    const makeIloc = (offset: number) =>
      fullbox(
        'iloc',
        0,
        0,
        new Uint8Array([
          0x44,
          0x00,
          ...u16be(1),
          ...u16be(1),
          ...u16be(0),
          ...u16be(1),
          ...u32be(offset),
          ...u32be(mdatPayload.length),
        ]),
      );
    const metaSize = fullbox(
      'meta',
      0,
      0,
      concatBytes([hdlr, pitm, makeIloc(0), iinf, iprp]),
    ).length;
    const meta = fullbox(
      'meta',
      0,
      0,
      concatBytes([hdlr, pitm, makeIloc(ftyp.length + metaSize + 8), iinf, iprp]),
    );
    const heic = concatBytes([ftyp, meta, box('mdat', mdatPayload)]);

    expect(inspectHeicContainer(heic)).toEqual({
      status: 'ok',
      hasContainerTransform: true,
      exifOrientation: null,
    });
    const [decoded] = await decodeHeicToRgba(heic, { yieldBetweenTiles: false });
    expect(decoded?.width).toBe(16);
    expect(decoded?.height).toBe(16);
    expect(decoded?.data[0]).toBeGreaterThan(200); // Red channel
    expect(decoded?.data[1]).toBeLessThan(20);
  });
});
