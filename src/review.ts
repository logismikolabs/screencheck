import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { screencap, type CaptureResult, type ScreencapOptions, type ScreenshotArtifact } from 'screencap';
import { runHeuristics } from './heuristics.js';
import { slicePngVertically } from './image.js';
import { resolveReviewer } from './providers.js';
import { writeReports } from './report.js';
import type {
  CheckProgressEvent,
  CheckResult,
  CheckSummary,
  ConsistencyOptions,
  ConsistencyReview,
  IssueCategory,
  PageReview,
  ReportFormat,
  ScreencheckOptions,
  Severity,
  TokenUsage,
  VisionIssueDraft,
  VisualIssue,
} from './types.js';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 3,
  major: 2,
  minor: 1,
  info: 0,
};

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));

  async function runner(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function validateCaptureManifest(raw: unknown, manifestPath: string): CaptureResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid capture manifest: expected a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.screenshots) || !Array.isArray(obj.failures)) {
    throw new Error('Invalid capture manifest: "screenshots" and "failures" must be arrays.');
  }
  const baseDir = path.dirname(path.resolve(manifestPath));
  const screenshots: ScreenshotArtifact[] = obj.screenshots.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid capture manifest: screenshot entries must be objects.');
    }
    const s = entry as Record<string, unknown>;
    if (
      typeof s.url !== 'string' ||
      typeof s.path !== 'string' ||
      typeof s.viewport !== 'string' ||
      typeof s.width !== 'number' ||
      typeof s.height !== 'number' ||
      typeof s.durationMs !== 'number' ||
      typeof s.fullPage !== 'boolean'
    ) {
      throw new Error('Invalid capture manifest: screenshot entry is missing required fields.');
    }
    const resolvedPath = path.isAbsolute(s.path) ? path.resolve(s.path) : path.resolve(baseDir, s.path);
    const rel = path.relative(baseDir, resolvedPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid capture manifest: screenshot path escapes the manifest directory: ${s.path}`);
    }
    return { ...(s as unknown as ScreenshotArtifact), path: resolvedPath };
  });
  const failures = obj.failures.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid capture manifest: failure entries must be objects.');
    }
    const f = entry as Record<string, unknown>;
    if (typeof f.url !== 'string' || typeof f.error !== 'string') {
      throw new Error('Invalid capture manifest: failure entry is missing required fields.');
    }
    return {
      url: f.url,
      error: f.error,
      ...(typeof f.viewport === 'string' ? { viewport: f.viewport } : {}),
    };
  });
  return {
    screenshots,
    failures,
    discoveredUrls: Array.isArray(obj.discoveredUrls)
      ? obj.discoveredUrls.filter((u): u is string => typeof u === 'string')
      : [],
    totalDurationMs: typeof obj.totalDurationMs === 'number' ? obj.totalDurationMs : 0,
    ...(typeof obj.manifestPath === 'string' ? { manifestPath: obj.manifestPath } : {}),
  };
}

function normalizeDraftIssue(
  draft: VisionIssueDraft,
  id: string,
  defaults: {
    pageUrl?: string;
    viewport?: string;
    screenshotPath?: string;
  },
): VisualIssue {
  return {
    id,
    severity: draft.severity,
    category: draft.category,
    title: draft.title,
    description: draft.description,
    pageUrl: draft.pageUrl ?? defaults.pageUrl,
    viewport: draft.viewport ?? defaults.viewport,
    screenshotPath: defaults.screenshotPath,
    affectedPages: draft.affectedPages,
    affectedViewports: draft.affectedViewports,
    suggestion: draft.suggestion,
    source: 'vision',
    confidence: draft.confidence,
  };
}

function computeSummary(
  capture: CaptureResult,
  issues: VisualIssue[],
  durationMs: number,
  tokenUsage?: TokenUsage,
): CheckSummary {
  const bySeverity: Record<Severity, number> = {
    critical: 0,
    major: 0,
    minor: 0,
    info: 0,
  };
  const byCategory: Partial<Record<IssueCategory, number>> = {};

  for (const issue of issues) {
    bySeverity[issue.severity]++;
    byCategory[issue.category] = (byCategory[issue.category] ?? 0) + 1;
  }

  const uniquePages = new Set<string>([
    ...capture.screenshots.map((s) => s.url),
    ...capture.failures.map((f) => f.url),
  ]);

  return {
    totalPages: uniquePages.size,
    totalScreenshots: capture.screenshots.length,
    totalIssues: issues.length,
    bySeverity,
    byCategory,
    durationMs,
    ...(tokenUsage && tokenUsage.totalTokens > 0 ? { tokenUsage } : {}),
  };
}

function evaluatePassed(issues: VisualIssue[], failOn: Severity | 'none'): boolean {
  if (failOn === 'none') return true;
  const threshold = SEVERITY_RANK[failOn];
  return !issues.some((issue) => SEVERITY_RANK[issue.severity] >= threshold);
}

function resolveConsistencyOptions(
  opt?: boolean | ConsistencyOptions,
): Required<ConsistencyOptions> | null {
  if (opt === false) return null;
  if (opt === true || opt === undefined) {
    return { crossPage: true, crossViewport: true, maxBatchSize: 8 };
  }
  return {
    crossPage: opt.crossPage ?? true,
    crossViewport: opt.crossViewport ?? true,
    maxBatchSize: opt.maxBatchSize ?? 8,
  };
}

function emitProgress(
  onProgress: ((event: CheckProgressEvent) => void) | undefined,
  event: CheckProgressEvent,
): void {
  onProgress?.(event);
}

/**
 * Review an already-captured `screencap` CaptureResult for visual issues and inconsistencies.
 */
export async function reviewCaptures(
  capture: CaptureResult,
  options: Omit<
    ScreencheckOptions,
    'baseUrl' | 'pages' | 'discover' | 'viewports' | 'capture' | 'captureResult'
  > = {},
): Promise<CheckResult> {
  const startedAt = Date.now();
  const rules = options.rules ?? [];
  const concurrency = Math.max(1, options.concurrency ?? 3);

  // 1. Deterministic heuristic checks
  emitProgress(options.onProgress, {
    phase: 'heuristics',
    completed: 0,
    total: 1,
    detail: 'Running local heuristic checks',
    status: 'ok',
  });
  const heuristicIssues = await runHeuristics(capture, options.heuristics);
  emitProgress(options.onProgress, {
    phase: 'heuristics',
    completed: 1,
    total: 1,
    detail: `Found ${heuristicIssues.length} heuristic issue(s)`,
    status: 'ok',
  });

  // 2. Resolve Vision reviewer
  const reviewer = resolveReviewer(options.reviewer);
  if (!reviewer && options.requireReviewer) {
    throw new Error(
      'No vision reviewer configured. Pass `reviewer` or set OPENAI_API_KEY, ANTHROPIC_API_KEY, or GEMINI_API_KEY.',
    );
  }

  let issueSeq = 1;
  const pageReviews: PageReview[] = [];
  const consistencyReviews: ConsistencyReview[] = [];
  const totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const addUsage = (usage?: TokenUsage) => {
    if (!usage) return;
    totalUsage.promptTokens += usage.promptTokens;
    totalUsage.completionTokens += usage.completionTokens;
    totalUsage.totalTokens += usage.totalTokens;
  };

  if (reviewer && capture.screenshots.length > 0) {
    const pageLimit =
      options.maxReviewPages && options.maxReviewPages > 0 ? options.maxReviewPages : Infinity;
    const screenshotsToReview: Array<{
      artifact: ScreenshotArtifact;
      allowedTiles: number;
    }> = [];
    let remainingUnits = pageLimit;
    for (const artifact of capture.screenshots) {
      if (remainingUnits <= 0) break;
      let estimatedUnits = 1;
      if (options.tileHeight && options.tileHeight > 0 && artifact.height > options.tileHeight) {
        const step = Math.max(1, options.tileHeight - 150);
        estimatedUnits = 1 + Math.ceil((artifact.height - options.tileHeight) / step);
      }
      const allowedTiles = Math.min(estimatedUnits, remainingUnits);
      screenshotsToReview.push({ artifact, allowedTiles });
      remainingUnits -= allowedTiles;
    }

    let tempTileDir: string | null = null;
    if (options.tileHeight && options.tileHeight > 0) {
      tempTileDir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-tiles-'));
    }

    try {
      // 3. Per-page visual review
      let completedPages = 0;
      const totalPages = screenshotsToReview.length;

      const reviews = await runWithConcurrency(
        screenshotsToReview,
        concurrency,
        async ({ artifact, allowedTiles }, unitIndex) => {
          const pageStart = Date.now();
          const failPage = (message: string, issues: VisualIssue[] = []): PageReview => {
            completedPages++;
            emitProgress(options.onProgress, {
              phase: 'page-review',
              completed: completedPages,
              total: totalPages,
              detail: `${artifact.url} (${artifact.viewport})`,
              status: 'error',
              error: message,
            });
            issues.push({
              id: `vision-err-${issueSeq++}`,
              severity: 'major',
              category: 'capture-error',
              title: `Vision review failed for ${artifact.url} (${artifact.viewport})`,
              description: message,
              pageUrl: artifact.url,
              viewport: artifact.viewport,
              screenshotPath: artifact.path,
              source: 'vision',
            });
            return {
              url: artifact.url,
              viewport: artifact.viewport,
              screenshotPath: artifact.path,
              issues,
              durationMs: Date.now() - pageStart,
            } satisfies PageReview;
          };

          try {
            const tiles =
              tempTileDir && options.tileHeight
                ? await slicePngVertically(
                    artifact.path,
                    path.join(tempTileDir, `unit-${unitIndex}`),
                    options.tileHeight,
                  )
                : null;

            const reviewUnits: Array<{
              target: ScreenshotArtifact;
              region?: { yOffset: number; height: number; tileIndex: number; totalTiles: number };
            }> =
              tiles && tiles.length > 1
                ? tiles.slice(0, allowedTiles).map((tile, t) => ({
                    target: {
                      ...artifact,
                      path: tile.path,
                      width: tile.width,
                      height: tile.height,
                    },
                    region: {
                      yOffset: tile.yOffset,
                      height: tile.height,
                      tileIndex: t + 1,
                      totalTiles: tiles.length,
                    },
                  }))
                : [{ target: artifact }];

            const normalized: VisualIssue[] = [];
            const summaries: string[] = [];
            let reviewError: string | null = null;

            for (const unit of reviewUnits) {
              try {
                const output = await reviewer.reviewPage({
                  artifact: unit.target,
                  rules,
                  region: unit.region,
                });
                addUsage(output.usage);
                if (output.summary) summaries.push(output.summary);
                for (const draft of output.issues) {
                  normalized.push(
                    normalizeDraftIssue(draft, `vision-page-${issueSeq++}`, {
                      pageUrl: artifact.url,
                      viewport: artifact.viewport,
                      screenshotPath: artifact.path,
                    }),
                  );
                }
              } catch (err) {
                // Keep issues already found in earlier tiles.
                reviewError = err instanceof Error ? err.message : String(err);
                break;
              }
            }

            if (reviewError) {
              const failed = failPage(reviewError, normalized);
              return { ...failed, summary: summaries.join(' ').trim() || undefined };
            }

            completedPages++;
            emitProgress(options.onProgress, {
              phase: 'page-review',
              completed: completedPages,
              total: totalPages,
              detail: `${artifact.url} (${artifact.viewport})`,
              status: 'ok',
            });
            return {
              url: artifact.url,
              viewport: artifact.viewport,
              screenshotPath: artifact.path,
              issues: normalized,
              summary: summaries.join(' ').trim() || undefined,
              durationMs: Date.now() - pageStart,
            } satisfies PageReview;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return failPage(message);
          }
        },
      );
      pageReviews.push(...reviews);

      // 4. Cross-page & cross-viewport consistency reviews
      const consistencyOpts = resolveConsistencyOptions(options.consistency);
      if (consistencyOpts && !reviewer.reviewConsistency) {
        emitProgress(options.onProgress, {
          phase: 'consistency-review',
          completed: 0,
          total: 0,
          detail: 'The configured reviewer does not implement reviewConsistency; skipping consistency review.',
          status: 'ok',
        });
      }
      if (consistencyOpts && reviewer.reviewConsistency) {
        interface ConsistencyTask {
          scope: 'cross-page' | 'cross-viewport';
          viewport?: string;
          pageUrl?: string;
          artifacts: ScreenshotArtifact[];
        }
        const tasks: ConsistencyTask[] = [];

        if (consistencyOpts.crossPage) {
          const byViewport = new Map<string, ScreenshotArtifact[]>();
          for (const { artifact: s } of screenshotsToReview) {
            const list = byViewport.get(s.viewport) ?? [];
            list.push(s);
            byViewport.set(s.viewport, list);
          }
          for (const [viewport, list] of byViewport.entries()) {
            if (list.length < 2) continue;
            for (const batch of chunkArray(list, consistencyOpts.maxBatchSize)) {
              if (batch.length >= 2) {
                tasks.push({ scope: 'cross-page', viewport, artifacts: batch });
              }
            }
          }
        }

        if (consistencyOpts.crossViewport) {
          const byUrl = new Map<string, ScreenshotArtifact[]>();
          for (const { artifact: s } of screenshotsToReview) {
            const list = byUrl.get(s.url) ?? [];
            list.push(s);
            byUrl.set(s.url, list);
          }
          for (const [pageUrl, list] of byUrl.entries()) {
            if (list.length < 2) continue;
            for (const batch of chunkArray(list, consistencyOpts.maxBatchSize)) {
              if (batch.length >= 2) {
                tasks.push({ scope: 'cross-viewport', pageUrl, artifacts: batch });
              }
            }
          }
        }

        let completedConsistency = 0;
        const totalConsistency = tasks.length;

        const cResults = await runWithConcurrency(tasks, concurrency, async (task) => {
          const cStart = Date.now();
          try {
            const output = await reviewer.reviewConsistency!({
              scope: task.scope,
              artifacts: task.artifacts,
              rules,
            });
            addUsage(output.usage);
            const normalized = output.issues.map((draft) =>
              normalizeDraftIssue(draft, `vision-consistency-${issueSeq++}`, {
                pageUrl: task.pageUrl,
                viewport: task.viewport,
                screenshotPath: task.artifacts[0]?.path,
              }),
            );
            completedConsistency++;
            emitProgress(options.onProgress, {
              phase: 'consistency-review',
              completed: completedConsistency,
              total: totalConsistency,
              detail: `${task.scope}: ${task.viewport ?? task.pageUrl ?? ''}`,
              status: 'ok',
            });
            return {
              scope: task.scope,
              viewport: task.viewport,
              pageUrl: task.pageUrl,
              issues: normalized,
              summary: output.summary,
              durationMs: Date.now() - cStart,
            } satisfies ConsistencyReview;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            completedConsistency++;
            emitProgress(options.onProgress, {
              phase: 'consistency-review',
              completed: completedConsistency,
              total: totalConsistency,
              detail: `${task.scope}: ${task.viewport ?? task.pageUrl ?? ''}`,
              status: 'error',
              error: message,
            });
            return {
              scope: task.scope,
              viewport: task.viewport,
              pageUrl: task.pageUrl,
              issues: [
                {
                  id: `vision-consistency-err-${issueSeq++}`,
                  severity: 'major',
                  category: 'capture-error',
                  title: `Consistency review failed (${task.scope})`,
                  description: message,
                  pageUrl: task.pageUrl,
                  viewport: task.viewport,
                  source: 'vision',
                },
              ],
              durationMs: Date.now() - cStart,
            } satisfies ConsistencyReview;
          }
        });
        consistencyReviews.push(...cResults);
      }
    } finally {
      if (tempTileDir) {
        await rm(tempTileDir, { recursive: true, force: true });
      }
    }
  }

  // 5. Aggregate & filter
  const ignored = new Set<IssueCategory>(options.ignoreCategories ?? []);
  const keepIssue = (issue: VisualIssue): boolean => !ignored.has(issue.category);
  for (const review of pageReviews) {
    review.issues = review.issues.filter(keepIssue);
  }
  for (const review of consistencyReviews) {
    review.issues = review.issues.filter(keepIssue);
  }
  const allIssues = [
    ...heuristicIssues,
    ...pageReviews.flatMap((r) => r.issues),
    ...consistencyReviews.flatMap((r) => r.issues),
  ].filter(keepIssue);

  const durationMs = Date.now() - startedAt;
  const summary = computeSummary(capture, allIssues, durationMs, totalUsage);
  const passed = evaluatePassed(allIssues, options.failOn ?? 'major');

  const result: CheckResult = {
    passed,
    issues: allIssues,
    pageReviews,
    consistencyReviews,
    capture,
    summary,
  };

  // 6. Write report files if enabled
  if (options.report !== false) {
    const reportCfg = typeof options.report === 'object' ? options.report : {};
    const formats: ReportFormat[] = reportCfg.formats ?? ['json', 'markdown'];
    const inferredDir =
      reportCfg.dir ??
      options.outDir ??
      (options.manifestPath
        ? path.dirname(path.resolve(options.manifestPath))
        : capture.manifestPath
          ? path.dirname(capture.manifestPath)
          : './screencheck-report');

    emitProgress(options.onProgress, {
      phase: 'report',
      completed: 0,
      total: 1,
      detail: `Writing ${formats.join(', ')} report(s) to ${inferredDir}`,
      status: 'ok',
    });
    result.reportPaths = await writeReports(result, inferredDir, formats);
    emitProgress(options.onProgress, {
      phase: 'report',
      completed: 1,
      total: 1,
      detail: `Reports saved to ${inferredDir}`,
      status: 'ok',
    });
  }

  return result;
}

/**
 * Capture screenshots with `screencap` (or load an existing manifest/CaptureResult)
 * and review them for visual issues and inconsistencies.
 */
export async function screencheck(options: ScreencheckOptions): Promise<CheckResult> {
  let capture: CaptureResult;

  if (options.captureResult) {
    capture = options.captureResult;
  } else if (options.manifestPath) {
    const raw = await readFile(options.manifestPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Cannot parse capture manifest ${options.manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    capture = validateCaptureManifest(parsed, options.manifestPath);
  } else {
    const screencapOptions: ScreencapOptions = {
      ...options.capture,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.pages !== undefined ? { pages: options.pages } : {}),
      ...(options.discover !== undefined ? { discover: options.discover } : {}),
      ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
      ...(options.viewports !== undefined ? { viewports: options.viewports } : {}),
      onProgress: (event) => {
        options.capture?.onProgress?.(event);
        emitProgress(options.onProgress, {
          phase: 'capture',
          completed: event.completed,
          total: event.total,
          detail: `${event.url}${event.viewport ? ` (${event.viewport})` : ''}`,
          status: event.status,
          error: event.error,
        });
      },
    };

    capture = await screencap(screencapOptions);
  }

  return reviewCaptures(capture, options);
}
