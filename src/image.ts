import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

export interface ImageMetadata {
  format: 'png' | 'jpeg' | 'unknown';
  width?: number;
  height?: number;
  byteLength: number;
  sha256: string;
  /** Fraction (0..1) of sampled pixels matching the dominant sampled color (PNG only). */
  uniformityRatio?: number;
  /** 64-bit perceptual difference hash (16 hex chars, PNG only). */
  dhash?: string;
}

export interface DecodedPng {
  width: number;
  height: number;
  channels: number;
  /** Unfiltered pixel data (width * height * channels bytes). */
  pixels: Uint8Array;
}

export interface ImageTile {
  path: string;
  yOffset: number;
  width: number;
  height: number;
}

export interface ImageDiffResult {
  comparable: boolean;
  diffRatio: number;
  changedPixels: number;
  totalPixels: number;
  baselineWidth?: number;
  baselineHeight?: number;
  currentWidth?: number;
  currentHeight?: number;
  diffPath?: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Encode raw 8-bit RGB or RGBA pixel data into a PNG buffer.
 */
export function encodePng(
  width: number,
  height: number,
  channels: 3 | 4,
  pixels: Uint8Array,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * channels;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rawRow = y * (1 + stride);
    raw[rawRow] = 0; // filter None
    const srcStart = y * stride;
    raw.set(pixels.subarray(srcStart, srcStart + stride), rawRow + 1);
  }

  const idat = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function getPngChannels(colorType: number): number | undefined {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Indexed palette
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      return undefined;
  }
}

/**
 * Decode a non-interlaced 8-bit PNG buffer into raw unfiltered pixel bytes.
 */
export function decodePngBuffer(buf: Buffer): DecodedPng | null {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const interlace = buf[28];

  const channels = getPngChannels(colorType);
  if (bitDepth !== 8 || !channels || interlace !== 0 || width === 0 || height === 0) {
    return null;
  }

  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buf.length) break;
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (idatChunks.length === 0) {
    return null;
  }

  try {
    const raw = inflateSync(Buffer.concat(idatChunks));
    const stride = width * channels;
    if (raw.length < height * (1 + stride)) {
      return null;
    }

    const pixels = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const rowStart = y * (1 + stride);
      const filter = raw[rowStart];
      const outRowStart = y * stride;
      const prevRowStart = (y - 1) * stride;

      for (let i = 0; i < stride; i++) {
        const x = raw[rowStart + 1 + i];
        const a = i >= channels ? pixels[outRowStart + i - channels] : 0;
        const b = y > 0 ? pixels[prevRowStart + i] : 0;
        const c = y > 0 && i >= channels ? pixels[prevRowStart + i - channels] : 0;

        let val: number;
        switch (filter) {
          case 0:
            val = x;
            break;
          case 1:
            val = (x + a) & 0xff;
            break;
          case 2:
            val = (x + b) & 0xff;
            break;
          case 3:
            val = (x + ((a + b) >> 1)) & 0xff;
            break;
          case 4:
            val = (x + paethPredictor(a, b, c)) & 0xff;
            break;
          default:
            return null;
        }
        pixels[outRowStart + i] = val;
      }
    }

    return { width, height, channels, pixels };
  } catch {
    return null;
  }
}

function computeUniformity(decoded: DecodedPng): number | undefined {
  const { width, height, channels, pixels } = decoded;
  const rowStep = Math.max(1, Math.floor(height / 100));
  const colStep = Math.max(1, Math.floor(width / 100));
  const stride = width * channels;

  const colorCounts = new Map<string, number>();
  let sampled = 0;

  for (let y = 0; y < height; y += rowStep) {
    const rowStart = y * stride;
    for (let col = 0; col < width; col += colStep) {
      const idx = rowStart + col * channels;
      const key =
        channels >= 3
          ? `${pixels[idx] >> 2},${pixels[idx + 1] >> 2},${pixels[idx + 2] >> 2}`
          : `${pixels[idx] >> 2}`;
      colorCounts.set(key, (colorCounts.get(key) ?? 0) + 1);
      sampled++;
    }
  }

  if (sampled === 0) return undefined;
  let maxCount = 0;
  for (const count of colorCounts.values()) {
    if (count > maxCount) maxCount = count;
  }
  return maxCount / sampled;
}

function computeDhash(decoded: DecodedPng): string {
  const { width, height, channels, pixels } = decoded;
  const stride = width * channels;

  const grayAt = (gx: number, gy: number): number => {
    const x = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / 9));
    const y = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / 8));
    const idx = y * stride + x * channels;
    if (channels >= 3) {
      return 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
    }
    return pixels[idx];
  };

  let bits = 0n;
  let bitPos = 0n;
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      const left = grayAt(gx, gy);
      const right = grayAt(gx + 1, gy);
      if (left > right) {
        bits |= 1n << bitPos;
      }
      bitPos++;
    }
  }

  return bits.toString(16).padStart(16, '0');
}

/**
 * Compute Hamming distance between two 64-bit hex perceptual hashes.
 */
export function hammingDistance(hashA: string, hashB: string): number {
  let xor = BigInt(`0x${hashA}`) ^ BigInt(`0x${hashB}`);
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}

function parseJpegDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return {};
  }
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (marker >= 0xc0 && marker <= 0xc3 && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return {};
}

/**
 * Inspect a screenshot file on disk to extract dimensions, SHA-256, uniformity, and dHash.
 */
export async function inspectImage(filePath: string): Promise<ImageMetadata> {
  const buf = await readFile(filePath);
  const sha256 = createHash('sha256').update(buf).digest('hex');

  if (buf.length >= 33 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const decoded = decodePngBuffer(buf);
    if (!decoded) {
      return { format: 'png', width, height, byteLength: buf.length, sha256 };
    }
    return {
      format: 'png',
      width: decoded.width,
      height: decoded.height,
      byteLength: buf.length,
      sha256,
      uniformityRatio: computeUniformity(decoded),
      dhash: computeDhash(decoded),
    };
  }

  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    const parsed = parseJpegDimensions(buf);
    return {
      format: 'jpeg',
      width: parsed.width,
      height: parsed.height,
      byteLength: buf.length,
      sha256,
    };
  }

  return {
    format: 'unknown',
    byteLength: buf.length,
    sha256,
  };
}

/**
 * Slice a tall PNG vertically into overlapping tiles for higher-detail vision review.
 * Returns null if the image is not a decodable RGB/RGBA PNG or is already within `maxTileHeight`.
 */
export async function slicePngVertically(
  filePath: string,
  outDir: string,
  maxTileHeight: number,
  overlap = 150,
): Promise<ImageTile[] | null> {
  const buf = await readFile(filePath);
  const decoded = decodePngBuffer(buf);
  if (!decoded || (decoded.channels !== 3 && decoded.channels !== 4)) {
    return null;
  }
  if (decoded.height <= maxTileHeight) {
    return null;
  }

  await mkdir(outDir, { recursive: true });
  const stride = decoded.width * decoded.channels;
  const step = Math.max(100, maxTileHeight - overlap);
  const baseName = path.basename(filePath, path.extname(filePath));
  const tiles: ImageTile[] = [];

  let yOffset = 0;
  let idx = 1;
  while (yOffset < decoded.height) {
    const tileHeight = Math.min(maxTileHeight, decoded.height - yOffset);
    const slice = decoded.pixels.subarray(yOffset * stride, (yOffset + tileHeight) * stride);
    const pngBuf = encodePng(decoded.width, tileHeight, decoded.channels as 3 | 4, slice);
    const tilePath = path.join(outDir, `${baseName}.tile-${idx}.png`);
    await writeFile(tilePath, pngBuf);
    tiles.push({
      path: tilePath,
      yOffset,
      width: decoded.width,
      height: tileHeight,
    });
    if (yOffset + tileHeight >= decoded.height) break;
    yOffset += step;
    idx++;
  }

  return tiles;
}

/**
 * Compare two PNG screenshots pixel-by-pixel and optionally write a visual diff PNG.
 */
export async function comparePngImages(
  baselinePath: string,
  currentPath: string,
  diffOutPath?: string,
  channelThreshold = 10,
): Promise<ImageDiffResult> {
  const [baseBuf, currBuf] = await Promise.all([readFile(baselinePath), readFile(currentPath)]);
  const base = decodePngBuffer(baseBuf);
  const curr = decodePngBuffer(currBuf);

  if (!base || !curr) {
    return { comparable: false, diffRatio: 1, changedPixels: 0, totalPixels: 0 };
  }

  if (base.width !== curr.width || base.height !== curr.height) {
    return {
      comparable: false,
      diffRatio: 1,
      changedPixels: base.width * base.height,
      totalPixels: base.width * base.height,
      baselineWidth: base.width,
      baselineHeight: base.height,
      currentWidth: curr.width,
      currentHeight: curr.height,
    };
  }

  const totalPixels = base.width * base.height;
  const diffPixels = diffOutPath ? new Uint8Array(totalPixels * 3) : null;
  let changedPixels = 0;

  for (let i = 0; i < totalPixels; i++) {
    const bi = i * base.channels;
    const ci = i * curr.channels;
    const br = base.pixels[bi];
    const bg = base.channels >= 3 ? base.pixels[bi + 1] : br;
    const bb = base.channels >= 3 ? base.pixels[bi + 2] : br;

    const cr = curr.pixels[ci];
    const cg = curr.channels >= 3 ? curr.pixels[ci + 1] : cr;
    const cb = curr.channels >= 3 ? curr.pixels[ci + 2] : cr;

    const changed =
      Math.abs(br - cr) > channelThreshold ||
      Math.abs(bg - cg) > channelThreshold ||
      Math.abs(bb - cb) > channelThreshold;

    if (changed) {
      changedPixels++;
      if (diffPixels) {
        const di = i * 3;
        diffPixels[di] = 239;
        diffPixels[di + 1] = 68;
        diffPixels[di + 2] = 68;
      }
    } else if (diffPixels) {
      const di = i * 3;
      diffPixels[di] = cr >> 1;
      diffPixels[di + 1] = cg >> 1;
      diffPixels[di + 2] = cb >> 1;
    }
  }

  let writtenDiffPath: string | undefined;
  if (diffOutPath && diffPixels && changedPixels > 0) {
    await mkdir(path.dirname(diffOutPath), { recursive: true });
    await writeFile(diffOutPath, encodePng(curr.width, curr.height, 3, diffPixels));
    writtenDiffPath = diffOutPath;
  }

  return {
    comparable: true,
    diffRatio: totalPixels > 0 ? changedPixels / totalPixels : 0,
    changedPixels,
    totalPixels,
    baselineWidth: base.width,
    baselineHeight: base.height,
    currentWidth: curr.width,
    currentHeight: curr.height,
    diffPath: writtenDiffPath,
  };
}
