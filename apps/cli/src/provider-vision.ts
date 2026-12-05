import { randomInt } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

const palette = {
  red: [225, 30, 40],
  green: [25, 162, 67],
  blue: [20, 95, 230],
  yellow: [248, 216, 36],
  purple: [152, 55, 192],
  orange: [253, 131, 25],
} as const;

function pngChunk(name: string, bytes: Buffer): Buffer {
  const chunk = Buffer.alloc(bytes.length + 12);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(name, 4, 'ascii');
  bytes.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function createVisionProbe() {
  const colors = Object.keys(palette) as (keyof typeof palette)[];
  for (let index = colors.length - 1; index > 0; index--) {
    const next = randomInt(index + 1);
    [colors[index], colors[next]] = [colors[next]!, colors[index]!];
  }
  const width = 240;
  const height = 164;
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height, 255);
  for (let row = 0; row < height; row++) pixels[row * stride] = 0;
  colors.forEach((color, index) => {
    const x = 19 + (index % 3) * 72;
    const y = 18 + Math.floor(index / 3) * 72;
    const fill = Buffer.from(palette[color]);
    for (let row = y; row < y + 57; row++) {
      const start = row * stride + x * 3 + 1;
      pixels.fill(fill, start, start + 57 * 3);
    }
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const image = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
  return {
    image,
    prompt:
      'Look at the 2-by-3 grid of colored squares. Return only six color names, reading left to right, top row then bottom row. Use these names: red, green, blue, yellow, purple, orange.',
    matches(reply: string): boolean {
      const found = reply.toLowerCase().match(/\b(?:red|green|blue|yellow|purple|orange)\b/g);
      return found?.length === colors.length && colors.every((color, index) => found[index] === color);
    },
  };
}
