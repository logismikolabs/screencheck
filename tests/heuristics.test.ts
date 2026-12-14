import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CaptureResult } from 'screencap';
import { afterEach, describe, expect, it } from 'vitest';
import { runHeuristics } from '../src/heuristics.js';
import { createTestPng } from './image.test.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('runHeuristics', () => {
  it('flags capture failures, http errors, blank pages, short pages, and duplicate pages', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-heur-'));
    tempDirs.push(dir);

    const blankPath = path.join(dir, 'blank.png');
    const dupAPath = path.join(dir, 'dup-a.png');
    const dupBPath = path.join(dir, 'dup-b.png');
    const shortPath = path.join(dir, 'short.png');

    await writeFile(blankPath, createTestPng(1440, 900, () => [255, 255, 255]));
    const patterned = createTestPng(1440, 900, (x) =>
      x % 2 === 0 ? [10, 20, 30] : [200, 210, 220],
    );
    await writeFile(dupAPath, patterned);
    await writeFile(dupBPath, patterned);
    await writeFile(shortPath, createTestPng(1440, 40, (x) => (x % 3 === 0 ? [0, 0, 0] : [255, 255, 255])));

    const capture: CaptureResult = {
      screenshots: [
        {
          url: 'https://example.com/blank',
          path: blankPath,
          viewport: 'desktop',
          width: 1440,
          height: 900,
          fullPage: true,
          durationMs: 100,
          httpStatus: 200,
        },
        {
          url: 'https://example.com/a',
          path: dupAPath,
          viewport: 'desktop',
          width: 1440,
          height: 900,
          fullPage: true,
          durationMs: 100,
          httpStatus: 200,
        },
        {
          url: 'https://example.com/b',
          path: dupBPath,
          viewport: 'desktop',
          width: 1440,
          height: 900,
          fullPage: true,
          durationMs: 100,
          httpStatus: 500,
        },
        {
          url: 'https://example.com/short',
          path: shortPath,
          viewport: 'desktop',
          width: 1440,
          height: 900,
          fullPage: true,
          durationMs: 100,
          httpStatus: 200,
        },
      ],
      failures: [
        {
          url: 'https://example.com/broken',
          viewport: 'desktop',
          error: 'net::ERR_CONNECTION_REFUSED',
        },
      ],
      discoveredUrls: [],
      totalDurationMs: 400,
    };

    const issues = await runHeuristics(capture);
    const categories = issues.map((i) => i.category);

    expect(categories).toContain('capture-error');
    expect(categories).toContain('http-error');
    expect(categories).toContain('blank-page');
    expect(categories).toContain('duplicate-page');
    expect(categories).toContain('empty-state');
  });
});
