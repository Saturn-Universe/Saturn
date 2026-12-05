import { crc32 } from 'node:zlib';

export const maxToolImageBytes = 4 * 1024 * 1024;
const maxDimension = 4096;

interface ToolImage {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly width: number;
  readonly height: number;
}

type Dimensions = readonly [width: number, height: number];

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegFrameMarkers = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function pngDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return;
  let hasData = false;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const end = offset + 8 + bytes.readUInt32BE(offset);
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT' && end > offset + 8) hasData = true;
    if (type === 'IEND')
      return hasData && end === offset + 8 && end + 4 === bytes.length
        ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
        : undefined;
    offset = end + 4;
  }
  return;
}

function jpegDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 14 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
  let dimensions: Dimensions | undefined;
  for (let offset = 2; offset + 4 <= bytes.length; ) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (marker === 0xda) return length >= 6 && offset + length < bytes.length - 2 ? dimensions : undefined;
    if (jpegFrameMarkers.has(marker)) {
      if (length < 8) return;
      dimensions = [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
  return;
}

function webpDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 26 || bytes.readUInt32LE(4) + 8 !== bytes.length) return;
  const size = bytes.readUInt32LE(16);
  if (20 + size + (size % 2) > bytes.length) return;
  const type = bytes.toString('ascii', 12, 16);
  if (type === 'VP8X' && size === 10) {
    let offset = 30;
    let hasFrame = false;
    for (; offset + 8 <= bytes.length; ) {
      const name = bytes.toString('ascii', offset, offset + 4);
      const payloadSize = bytes.readUInt32LE(offset + 4);
      if (['VP8 ', 'VP8L', 'ANMF'].includes(name) && payloadSize > 5) hasFrame = true;
      offset += 8 + payloadSize + (payloadSize % 2);
    }
    return hasFrame && offset === bytes.length
      ? [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)]
      : undefined;
  }
  if (type === 'VP8L' && size > 5 && bytes[20] === 0x2f) {
    const dimensions = bytes.readUInt32LE(21);
    return [1 + (dimensions & 0x3fff), 1 + ((dimensions >>> 14) & 0x3fff)];
  }
  if (type === 'VP8 ' && size > 10 && bytes.readUIntBE(23, 3) === 0x9d012a)
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  return;
}

export function inspectToolImage(content: Uint8Array): ToolImage | 'oversized' | undefined {
  if (content.byteLength > maxToolImageBytes) return 'oversized';
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  let mediaType: ToolImage['mediaType'];
  let dimensions: Dimensions | undefined;
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    mediaType = 'image/png';
    dimensions = pngDimensions(bytes);
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    mediaType = 'image/jpeg';
    dimensions = jpegDimensions(bytes);
  } else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    mediaType = 'image/webp';
    dimensions = webpDimensions(bytes);
  } else return;
  if (!dimensions || dimensions.some((value) => value < 1)) return;
  const [width, height] = dimensions;
  return width > maxDimension || height > maxDimension ? 'oversized' : { mediaType, width, height };
}
