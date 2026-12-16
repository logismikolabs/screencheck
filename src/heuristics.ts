import { access } from 'node:fs/promises';
import path from 'node:path';
import type { CaptureResult, ScreenshotArtifact } from 'screencap';
import { comparePngImages, hammingDistance, inspectImage, type ImageMetadata } from './image.js';
import type { HeuristicOptions, VisualIssue } from './types.js';

const DEFAULT_HEURISTICS = {
  blankPage: true,
  blankThreshold: 0.99,
  duplicatePage: true,
  nearDuplicatePage: true,
  nearDuplicateMaxDistance: 3,
  baselineThreshold: 0.01,
  httpErrors: true,
  captureErrors: true,
  dimensionAnomalies: true,
};

function resolveHeuristicOptions(options?: boolean | HeuristicOptions) {
  if (options === false) return null;
  if (options === true || options === undefined) {
    return { ...DEFAULT_HEURISTICS } as HeuristicOptions & typeof DEFAULT_HEURISTICS;
  }
  const merged: Record<string, unknown> = { ...DEFAULT_HEURISTICS };
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as unknown as HeuristicOptions & typeof DEFAULT_HEURISTICS;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run deterministic local heuristic checks on a `screencap` CaptureResult.
 */
export async function runHeuristics(
  capture: CaptureResult,
  options?: boolean | HeuristicOptions,
): Promise<VisualIssue[]> {
  const opts = resolveHeuristicOptions(options);
  if (!opts) return [];

  const issues: VisualIssue[] = [];
  let seq = 1;
  const nextId = (prefix: string): string => `${prefix}-${seq++}`;

  // 1. Capture failures
  if (opts.captureErrors) {
    for (const failure of capture.failures) {
      issues.push({
        id: nextId('capture'),
        severity: 'critical',
        category: 'capture-error',
        title: `Failed to capture ${failure.url}`,
        description: failure.error,
        pageUrl: failure.url,
        viewport: failure.viewport,
        suggestion: 'Verify the URL is reachable, loads cleanly, and does not time out.',
        source: 'capture',
      });
    }
  }

  // 2. HTTP error status codes
  if (opts.httpErrors) {
    for (const artifact of capture.screenshots) {
      if (artifact.httpStatus !== undefined && artifact.httpStatus >= 400) {
        const isServerError = artifact.httpStatus >= 500;
        issues.push({
          id: nextId('http'),
          severity: isServerError ? 'critical' : 'major',
          category: 'http-error',
          title: `HTTP ${artifact.httpStatus} on ${artifact.url}`,
          description: `Page returned HTTP status ${artifact.httpStatus} at viewport "${artifact.viewport}".`,
          pageUrl: artifact.url,
          viewport: artifact.viewport,
          screenshotPath: artifact.path,
          suggestion: 'Check routing, authentication, or server logs for this endpoint.',
          source: 'capture',
        });
      }
    }
  }

  // 3. Inspect image files on disk
  const needsImageInspection =
    opts.blankPage ||
    opts.duplicatePage ||
    opts.nearDuplicatePage ||
    opts.dimensionAnomalies ||
    Boolean(opts.baselineDir);
  if (!needsImageInspection || capture.screenshots.length === 0) {
    return issues;
  }

  const inspected = new Map<ScreenshotArtifact, ImageMetadata>();
  for (const artifact of capture.screenshots) {
    try {
      const meta = await inspectImage(artifact.path);
      inspected.set(artifact, meta);
    } catch (err) {
      issues.push({
        id: nextId('file'),
        severity: 'critical',
        category: 'capture-error',
        title: `Unreadable screenshot for ${artifact.url}`,
        description: `Could not read screenshot at "${artifact.path}": ${err instanceof Error ? err.message : String(err)}`,
        pageUrl: artifact.url,
        viewport: artifact.viewport,
        screenshotPath: artifact.path,
        source: 'heuristic',
      });
    }
  }

  // 4. Blank / solid-color & dimension checks
  for (const [artifact, meta] of inspected.entries()) {
    if (opts.dimensionAnomalies) {
      if (!meta.width || !meta.height) {
        issues.push({
          id: nextId('dim'),
          severity: 'major',
          category: 'capture-error',
          title: `Invalid image dimensions for ${artifact.url}`,
          description: `Screenshot "${artifact.path}" (${meta.format}) has missing or zero dimensions.`,
          pageUrl: artifact.url,
          viewport: artifact.viewport,
          screenshotPath: artifact.path,
          source: 'heuristic',
        });
      } else {
        if (meta.height < 100 && !artifact.selector) {
          issues.push({
            id: nextId('dim'),
            severity: 'major',
            category: 'empty-state',
            title: `Unusually short page height (${meta.height}px) on ${artifact.url}`,
            description: `Captured page height is only ${meta.height}px at viewport "${artifact.viewport}", which often indicates an empty or collapsed layout.`,
            pageUrl: artifact.url,
            viewport: artifact.viewport,
            screenshotPath: artifact.path,
            suggestion: 'Inspect the page to ensure content rendered and root containers did not collapse.',
            source: 'heuristic',
          });
        }
        if (meta.width < artifact.width && !artifact.selector) {
          issues.push({
            id: nextId('dim'),
            severity: 'minor',
            category: 'layout',
            title: `Image width (${meta.width}px) is narrower than viewport (${artifact.width}px)`,
            description: `Screenshot width ${meta.width}px is smaller than configured viewport width ${artifact.width}px.`,
            pageUrl: artifact.url,
            viewport: artifact.viewport,
            screenshotPath: artifact.path,
            source: 'heuristic',
          });
        }
      }
    }

    if (
      opts.blankPage &&
      meta.uniformityRatio !== undefined &&
      meta.uniformityRatio >= opts.blankThreshold
    ) {
      const pct = (meta.uniformityRatio * 100).toFixed(1);
      issues.push({
        id: nextId('blank'),
        severity: 'critical',
        category: 'blank-page',
        title: `Blank or solid-color page on ${artifact.url}`,
        description: `${pct}% of sampled pixels in "${artifact.path}" are uniform at viewport "${artifact.viewport}".`,
        pageUrl: artifact.url,
        viewport: artifact.viewport,
        screenshotPath: artifact.path,
        suggestion: 'Check for unhandled runtime errors, failed hydration, or missing root mount.',
        source: 'heuristic',
      });
    }
  }

  // 5. Exact duplicate screenshots across distinct URLs at the same viewport
  const exactDuplicatePairs = new Set<string>();
  if (opts.duplicatePage) {
    const byViewportAndHash = new Map<string, ScreenshotArtifact[]>();
    for (const [artifact, meta] of inspected.entries()) {
      const key = `${artifact.viewport}::${meta.sha256}`;
      const list = byViewportAndHash.get(key) ?? [];
      list.push(artifact);
      byViewportAndHash.set(key, list);
    }

    for (const group of byViewportAndHash.values()) {
      const uniqueUrls = Array.from(new Set(group.map((a) => a.url)));
      if (uniqueUrls.length > 1) {
        for (let i = 0; i < uniqueUrls.length; i++) {
          for (let j = i + 1; j < uniqueUrls.length; j++) {
            exactDuplicatePairs.add(`${group[0].viewport}::${uniqueUrls[i]}::${uniqueUrls[j]}`);
            exactDuplicatePairs.add(`${group[0].viewport}::${uniqueUrls[j]}::${uniqueUrls[i]}`);
          }
        }
        const viewport = group[0].viewport;
        issues.push({
          id: nextId('dup'),
          severity: 'major',
          category: 'duplicate-page',
          title: `Identical screenshots across ${uniqueUrls.length} pages (${viewport})`,
          description: `Multiple distinct URLs produced pixel-identical screenshots at viewport "${viewport}": ${uniqueUrls.join(', ')}. This may indicate a soft 404, fallback route, or auth redirect.`,
          viewport,
          screenshotPath: group[0].path,
          affectedPages: uniqueUrls,
          suggestion: 'Verify each route renders its own distinct content rather than a shared fallback or login page.',
          source: 'heuristic',
        });
      }
    }
  }

  // 6. Perceptual near-duplicate screenshots via dHash
  if (opts.nearDuplicatePage) {
    const byViewport = new Map<string, Array<{ artifact: ScreenshotArtifact; dhash: string }>>();
    for (const [artifact, meta] of inspected.entries()) {
      if (!meta.dhash) continue;
      // Skip blank pages from near-duplicate grouping
      if (
        opts.blankPage &&
        meta.uniformityRatio !== undefined &&
        meta.uniformityRatio >= opts.blankThreshold
      ) {
        continue;
      }
      const list = byViewport.get(artifact.viewport) ?? [];
      list.push({ artifact, dhash: meta.dhash });
      byViewport.set(artifact.viewport, list);
    }

    const reportedPairs = new Set<string>();
    for (const [viewport, entries] of byViewport.entries()) {
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const a = entries[i];
          const b = entries[j];
          if (a.artifact.url === b.artifact.url) continue;
          const pairKey = `${viewport}::${a.artifact.url}::${b.artifact.url}`;
          if (exactDuplicatePairs.has(pairKey) || reportedPairs.has(pairKey)) continue;

          const dist = hammingDistance(a.dhash, b.dhash);
          if (dist <= opts.nearDuplicateMaxDistance) {
            reportedPairs.add(pairKey);
            issues.push({
              id: nextId('neardup'),
              severity: 'minor',
              category: 'duplicate-page',
              title: `Near-identical screenshots on ${a.artifact.url} and ${b.artifact.url} (${viewport})`,
              description: `Screenshots have perceptual dHash distance ${dist} (threshold <= ${opts.nearDuplicateMaxDistance}) at viewport "${viewport}".`,
              viewport,
              screenshotPath: a.artifact.path,
              affectedPages: [a.artifact.url, b.artifact.url],
              suggestion: 'Verify both routes render distinct page content rather than a shared template or error state.',
              source: 'heuristic',
            });
          }
        }
      }
    }
  }

  // 7. Baseline visual regression comparison
  if (opts.baselineDir) {
    for (const artifact of inspected.keys()) {
      const fileName = path.basename(artifact.path);
      const baselinePath = path.join(opts.baselineDir, fileName);
      if (!(await fileExists(baselinePath))) {
        continue;
      }
      const diffOutPath = opts.diffDir
        ? path.join(opts.diffDir, `${path.basename(fileName, path.extname(fileName))}.diff.png`)
        : undefined;
      let diff;
      try {
        diff = await comparePngImages(baselinePath, artifact.path, diffOutPath);
      } catch (err) {
        issues.push({
          id: nextId('regress'),
          severity: 'major',
          category: 'capture-error',
          title: `Baseline comparison failed on ${artifact.url}`,
          description: `Could not compare "${artifact.path}" with baseline "${baselinePath}": ${err instanceof Error ? err.message : String(err)}`,
          pageUrl: artifact.url,
          viewport: artifact.viewport,
          screenshotPath: artifact.path,
          suggestion: 'Verify both baseline and current screenshots are readable PNG/JPEG images.',
          source: 'heuristic',
        });
        continue;
      }

      if (!diff.comparable) {
        issues.push({
          id: nextId('regress'),
          severity: 'major',
          category: 'visual-regression',
          title: `Viewport/dimension mismatch vs baseline on ${artifact.url}`,
          description: `Baseline (${diff.baselineWidth ?? '?'}x${diff.baselineHeight ?? '?'}) and current (${diff.currentWidth ?? '?'}x${diff.currentHeight ?? '?'}) dimensions do not match at "${artifact.viewport}".`,
          pageUrl: artifact.url,
          viewport: artifact.viewport,
          screenshotPath: artifact.path,
          suggestion: 'Inspect layout height changes or update baseline screenshots if intentional.',
          source: 'heuristic',
        });
      } else if (diff.diffRatio > opts.baselineThreshold) {
        const pct = (diff.diffRatio * 100).toFixed(2);
        issues.push({
          id: nextId('regress'),
          severity: diff.diffRatio > 0.1 ? 'major' : 'minor',
          category: 'visual-regression',
          title: `Visual regression (${pct}% pixels changed) on ${artifact.url}`,
          description: `${diff.changedPixels} of ${diff.totalPixels} pixels differ from baseline "${baselinePath}" at viewport "${artifact.viewport}".${diff.diffPath ? ` Diff image saved to "${diff.diffPath}".` : ''}`,
          pageUrl: artifact.url,
          viewport: artifact.viewport,
          screenshotPath: diff.diffPath ?? artifact.path,
          suggestion: 'Review the diff image and update baselines if the visual change is intentional.',
          source: 'heuristic',
        });
      }
    }
  }

  return issues;
}
