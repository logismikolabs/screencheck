import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CaptureResult } from 'screencap';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/cli.js';
import { parseVisionResponse } from '../src/providers.js';
import { formatMarkdownReport } from '../src/report.js';
import { reviewCaptures, screencheck } from '../src/review.js';
import type { CheckResult, VisionReviewer } from '../src/types.js';
import { createTestPng } from './image.test.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('parseVisionResponse', () => {
  it('parses fenced JSON and normalizes unknown severity/category', () => {
    const raw = `\`\`\`json
{
  "summary": "Header overlaps hero title.",
  "issues": [
    {
      "severity": "CRITICAL",
      "category": "overlap",
      "title": "Sticky header overlaps H1",
      "description": "Top nav covers the first line of the heading.",
      "suggestion": "Add top padding to main container.",
      "confidence": 0.92
    },
    {
      "severity": "unknown-sev",
      "category": "unknown-cat",
      "title": "Minor quirk",
      "description": "Something looks slightly off."
    }
  ]
}
\`\`\``;

    const parsed = parseVisionResponse(raw);
    expect(parsed.summary).toBe('Header overlaps hero title.');
    expect(parsed.issues).toHaveLength(2);
    expect(parsed.issues[0].severity).toBe('critical');
    expect(parsed.issues[0].category).toBe('overlap');
    expect(parsed.issues[1].severity).toBe('minor');
    expect(parsed.issues[1].category).toBe('other');
  });
});

describe('reviewCaptures', () => {
  it('runs page and consistency reviews, applies failOn, and writes reports', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-rev-'));
    tempDirs.push(dir);

    const homeDesktop = path.join(dir, 'home-desktop.png');
    const homeMobile = path.join(dir, 'home-mobile.png');
    const aboutDesktop = path.join(dir, 'about-desktop.png');

    await writeFile(homeDesktop, createTestPng(1440, 900, (x, y) => [x % 256, y % 256, 100]));
    await writeFile(homeMobile, createTestPng(390, 844, (x, y) => [x % 256, y % 256, 150]));
    await writeFile(aboutDesktop, createTestPng(1440, 900, (x, y) => [255 - (x % 256), (y * 3) % 256, 50]));

    const capture: CaptureResult = {
      screenshots: [
        {
          url: 'https://example.com/',
          path: homeDesktop,
          viewport: 'desktop',
          width: 1440,
          height: 900,
          fullPage: true,
          durationMs: 50,
          httpStatus: 200,
        },
        {
          url: 'https://example.com/',
          path: homeMobile,
          viewport: 'mobile',
          width: 390,
          height: 844,
          fullPage: true,
          durationMs: 50,
          httpStatus: 200,
        },
        {
          url: 'https://example.com/about',
          path: aboutDesktop,
          viewport: 'desktop',
          width: 1440,
          height: 900,
          fullPage: true,
          durationMs: 50,
          httpStatus: 200,
        },
      ],
      failures: [],
      discoveredUrls: [],
      totalDurationMs: 150,
    };

    const mockReviewer: VisionReviewer = {
      name: 'mock-vision',
      async reviewPage({ artifact }) {
        if (artifact.viewport === 'mobile') {
          return {
            summary: 'Overflow on mobile',
            issues: [
              {
                severity: 'major',
                category: 'overflow',
                title: 'Horizontal overflow on mobile',
                description: 'Hero card extends beyond 390px viewport.',
              },
            ],
          };
        }
        return { summary: 'Clean', issues: [] };
      },
      async reviewConsistency({ scope }) {
        if (scope === 'cross-page') {
          return {
            issues: [
              {
                severity: 'minor',
                category: 'inconsistency',
                title: 'Footer link spacing differs on /about',
                description: 'About page footer has tighter gap than home page.',
                affectedPages: ['https://example.com/', 'https://example.com/about'],
              },
            ],
          };
        }
        return { issues: [] };
      },
    };

    const reportDir = path.join(dir, 'reports');
    const result = await reviewCaptures(capture, {
      reviewer: mockReviewer,
      failOn: 'major',
      report: { dir: reportDir, formats: ['json', 'markdown', 'html'] },
    });

    expect(result.passed).toBe(false);
    expect(result.pageReviews).toHaveLength(3);
    expect(result.consistencyReviews).toHaveLength(2); // 1 cross-page (desktop), 1 cross-viewport (home)
    expect(result.summary.totalIssues).toBe(2);
    expect(result.summary.bySeverity.major).toBe(1);
    expect(result.summary.bySeverity.minor).toBe(1);
    expect(result.reportPaths?.json).toBeTruthy();
    expect(result.reportPaths?.markdown).toBeTruthy();
    expect(result.reportPaths?.html).toBeTruthy();

    const md = await readFile(result.reportPaths!.markdown!, 'utf8');
    expect(md).toContain('Horizontal overflow on mobile');
    const html = await readFile(result.reportPaths!.html!, 'utf8');
    expect(html).toContain('Screencheck Visual QA Report');
  });

  it('fails the gate when a vision review call fails', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-rev-'));
    tempDirs.push(dir);
    const shot = path.join(dir, 'home-desktop.png');
    await writeFile(shot, createTestPng(120, 400, (x, y) => [x % 256, y % 256, 100]));

    const capture: CaptureResult = {
      screenshots: [
        {
          url: 'https://example.com/',
          path: shot,
          viewport: 'desktop',
          width: 120,
          height: 400,
          fullPage: true,
          durationMs: 10,
        },
      ],
      failures: [],
      discoveredUrls: [],
      totalDurationMs: 10,
    };

    const failingReviewer: VisionReviewer = {
      name: 'failing',
      async reviewPage() {
        throw new Error('401 Unauthorized');
      },
    };

    const result = await reviewCaptures(capture, {
      reviewer: failingReviewer,
      consistency: false,
      heuristics: false,
      report: false,
      failOn: 'major',
    });

    expect(result.passed).toBe(false);
    expect(
      result.issues.some((i) => i.category === 'capture-error' && i.severity === 'major'),
    ).toBe(true);
  });

  it('rejects manifests whose screenshot paths escape the manifest directory', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-manifest-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        screenshots: [
          {
            url: 'https://example.com/',
            path: path.join(dir, '..', 'outside.png'),
            viewport: 'desktop',
            width: 120,
            height: 400,
            fullPage: true,
            durationMs: 10,
          },
        ],
        failures: [],
      }),
    );

    await expect(
      screencheck({ manifestPath, report: false, heuristics: false }),
    ).rejects.toThrow(/escapes the manifest directory/);
  });
});

describe('formatMarkdownReport', () => {
  it('escapes untrusted markdown and HTML in issue fields', () => {
    const result: CheckResult = {
      passed: false,
      issues: [
        {
          id: 'x',
          severity: 'major',
          category: 'other',
          title: '# <script>alert(1)</script> [link](https://x)',
          description: 'Line one\n![img](https://evil.example/x.png)',
          source: 'vision',
          pageUrl: 'https://example.com/"onclick=1',
        },
      ],
      pageReviews: [],
      consistencyReviews: [],
      capture: {
        screenshots: [],
        failures: [],
        discoveredUrls: [],
        totalDurationMs: 0,
      },
      summary: {
        totalPages: 0,
        totalScreenshots: 0,
        totalIssues: 1,
        bySeverity: { critical: 0, major: 1, minor: 0, info: 0 },
        byCategory: {},
        durationMs: 0,
      },
    };

    const md = formatMarkdownReport(result);
    expect(md).not.toContain('<script>');
    expect(md).not.toContain('\n### [MAJOR] #');
    expect(md).toContain('\\<script\\>');
    expect(md).toContain('\\!\\[img\\]');
  });
});

describe('parseCliArgs', () => {
  it('parses url, viewports, provider, rules, and heuristics-only flags', async () => {
    const parsed = await parseCliArgs([
      '--url',
      'https://example.com',
      '--viewports',
      'desktop,1280x720',
      '--provider',
      'gemini',
      '--rule',
      'No overlapping text',
      '--format',
      'json,html',
      '--fail-on',
      'critical',
    ]);

    expect(parsed.options.baseUrl).toBe('https://example.com');
    expect(parsed.options.viewports).toEqual([
      'desktop',
      { name: '1280x720', width: 1280, height: 720 },
    ]);
    expect(parsed.options.reviewer).toEqual({
      provider: 'gemini',
      model: undefined,
      baseUrl: undefined,
    });
    expect(parsed.options.rules).toEqual(['No overlapping text']);
    expect(parsed.options.failOn).toBe('critical');
  });
});
