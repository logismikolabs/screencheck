import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  comparePngImages,
  hammingDistance,
  inspectImage,
  slicePngVertically,
} from '../src/image.js';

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

function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function createTestPng(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => [number, number, number],
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelAt(x, y);
      const px = rowStart + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }

  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('inspectImage', () => {
  it('detects dimensions and high uniformity on a solid-color PNG', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-img-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'blank.png');
    await writeFile(filePath, createTestPng(120, 200, () => [255, 255, 255]));

    const meta = await inspectImage(filePath);
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(200);
    expect(meta.uniformityRatio).toBe(1);
    expect(meta.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('detects low uniformity on a multi-color PNG', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-img-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'patterned.png');
    await writeFile(
      filePath,
      createTestPng(120, 200, (x, y) =>
        (x + y) % 2 === 0 ? [20, 40, 200] : [240, 240, 240],
      ),
    );

    const meta = await inspectImage(filePath);
    expect(meta.format).toBe('png');
    expect(meta.uniformityRatio).toBeLessThan(0.6);
    expect(meta.dhash).toMatch(/^[a-f0-9]{16}$/);
  });

  it('computes small dHash distance for near-identical images and slices tall PNGs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-img-'));
    tempDirs.push(dir);

    const basePath = path.join(dir, 'base.png');
    const nearPath = path.join(dir, 'near.png');
    const diffOut = path.join(dir, 'diff.png');

    await writeFile(basePath, createTestPng(120, 500, (x, y) => [x % 256, y % 256, 100]));
    await writeFile(
      nearPath,
      createTestPng(120, 500, (x, y) =>
        y < 10 && x < 10 ? [255, 0, 0] : [x % 256, y % 256, 100],
      ),
    );

    const [m1, m2] = await Promise.all([inspectImage(basePath), inspectImage(nearPath)]);
    expect(hammingDistance(m1.dhash!, m2.dhash!)).toBeLessThanOrEqual(4);

    const diff = await comparePngImages(basePath, nearPath, diffOut);
    expect(diff.comparable).toBe(true);
    expect(diff.changedPixels).toBe(100);
    expect(diff.diffPath).toBe(diffOut);

    const tiles = await slicePngVertically(basePath, path.join(dir, 'tiles'), 220, 40);
    expect(tiles).not.toBeNull();
    expect(tiles!.length).toBe(3);
    expect(tiles![0].yOffset).toBe(0);
    expect(tiles![0].height).toBe(220);
  });
});
