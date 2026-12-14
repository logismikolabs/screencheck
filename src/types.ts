import type {
  CaptureInput,
  CaptureResult,
  DiscoverOptions,
  ScreencapOptions,
  ScreenshotArtifact,
  ViewportConfig,
  VIEWPORT_PRESETS,
} from 'screencap';

/**
 * Severity level of a visual issue or inconsistency.
 */
export type Severity = 'critical' | 'major' | 'minor' | 'info';

/**
 * Category of a visual issue or inconsistency.
 */
export type IssueCategory =
  | 'layout'
  | 'overflow'
  | 'overlap'
  | 'clipping'
  | 'contrast'
  | 'typography'
  | 'alignment'
  | 'broken-image'
  | 'empty-state'
  | 'inconsistency'
  | 'responsive'
  | 'navigation'
  | 'accessibility'
  | 'http-error'
  | 'capture-error'
  | 'blank-page'
  | 'duplicate-page'
  | 'visual-regression'
  | 'other';

/**
 * Origin of a detected issue.
 */
export type IssueSource = 'heuristic' | 'vision' | 'capture';

/**
 * A single visual issue or cross-page/viewport inconsistency.
 */
export interface VisualIssue {
  id: string;
  severity: Severity;
  category: IssueCategory;
  title: string;
  description: string;
  pageUrl?: string;
  viewport?: string;
  screenshotPath?: string;
  affectedPages?: string[];
  affectedViewports?: string[];
  suggestion?: string;
  source: IssueSource;
  confidence?: number;
}

/**
 * Visual review results for a single captured screenshot.
 */
export interface PageReview {
  url: string;
  viewport: string;
  screenshotPath: string;
  issues: VisualIssue[];
  summary?: string;
  durationMs: number;
}

/**
 * Consistency review results across multiple pages or viewports.
 */
export interface ConsistencyReview {
  scope: 'cross-page' | 'cross-viewport';
  viewport?: string;
  pageUrl?: string;
  issues: VisualIssue[];
  summary?: string;
  durationMs: number;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/**
 * Input passed to a VisionReviewer for reviewing a single page screenshot.
 */
export interface PageReviewInput {
  artifact: ScreenshotArtifact;
  rules: string[];
  /** Present when a tall screenshot was sliced into vertical tiles. */
  region?: {
    yOffset: number;
    height: number;
    tileIndex: number;
    totalTiles: number;
  };
}

/**
 * Input passed to a VisionReviewer for reviewing consistency across pages or viewports.
 */
export interface ConsistencyReviewInput {
  scope: 'cross-page' | 'cross-viewport';
  artifacts: ScreenshotArtifact[];
  rules: string[];
}

/**
 * Raw issue returned by a VisionReviewer before normalization.
 */
export interface VisionIssueDraft {
  severity: Severity;
  category: IssueCategory;
  title: string;
  description: string;
  pageUrl?: string;
  viewport?: string;
  affectedPages?: string[];
  affectedViewports?: string[];
  suggestion?: string;
  confidence?: number;
}

/**
 * Result returned by a VisionReviewer for a single page or consistency check.
 */
export interface VisionReviewOutput {
  issues: VisionIssueDraft[];
  summary?: string;
  usage?: TokenUsage;
}

/**
 * Pluggable vision reviewer interface for analyzing screenshots.
 */
export interface VisionReviewer {
  name: string;
  reviewPage(input: PageReviewInput): Promise<VisionReviewOutput>;
  reviewConsistency?(input: ConsistencyReviewInput): Promise<VisionReviewOutput>;
}

/**
 * Supported built-in vision provider names.
 */
export type VisionProviderName = 'openai' | 'anthropic' | 'gemini';

/**
 * Configuration for a built-in Vision LLM provider.
 */
export interface VisionProviderConfig {
  provider: VisionProviderName;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxTokens?: number;
  /** Retry attempts for HTTP 429/5xx or transient network errors (default: 2). */
  retries?: number;
}

/**
 * Options for deterministic local heuristic checks.
 */
export interface HeuristicOptions {
  /** Check for blank or solid-color screenshots (default: true). */
  blankPage?: boolean;
  /** Uniformity ratio threshold 0..1 above which a page is considered blank (default: 0.99). */
  blankThreshold?: number;
  /** Check for identical screenshots across different URLs at the same viewport (default: true). */
  duplicatePage?: boolean;
  /** Check for perceptually near-duplicate screenshots via dHash (default: true). */
  nearDuplicatePage?: boolean;
  /** Maximum 64-bit dHash Hamming distance to treat two pages as near-duplicates (default: 3). */
  nearDuplicateMaxDistance?: number;
  /** Directory of baseline screenshots (matched by filename) for pixel-diff regression checks. */
  baselineDir?: string;
  /** Directory to write visual diff PNGs when baseline regressions are detected. */
  diffDir?: string;
  /** Pixel diff ratio (0..1) above which a baseline mismatch is flagged (default: 0.01). */
  baselineThreshold?: number;
  /** Check for HTTP 4xx/5xx status codes reported by screencap (default: true). */
  httpErrors?: boolean;
  /** Check for capture failures reported by screencap (default: true). */
  captureErrors?: boolean;
  /** Check for image dimension anomalies (default: true). */
  dimensionAnomalies?: boolean;
}

/**
 * Options for cross-page and cross-viewport consistency reviews.
 */
export interface ConsistencyOptions {
  /** Review consistency across pages at the same viewport (default: true). */
  crossPage?: boolean;
  /** Review consistency across viewports for the same page (default: true). */
  crossViewport?: boolean;
  /** Maximum screenshots per consistency batch sent to the vision reviewer (default: 8). */
  maxBatchSize?: number;
}

/**
 * Report output configuration.
 */
export type ReportFormat = 'json' | 'markdown' | 'html';

export interface ReportOptions {
  /** Directory where reports are written (defaults to capture outDir or "./screencheck-report"). */
  dir?: string;
  /** Formats to write (default: ["json", "markdown"]). */
  formats?: ReportFormat[];
}

/**
 * Progress event emitted during capture and review phases.
 */
export interface CheckProgressEvent {
  phase: 'capture' | 'heuristics' | 'page-review' | 'consistency-review' | 'report';
  completed: number;
  total: number;
  detail?: string;
  status: 'ok' | 'error';
  error?: string;
}

/**
 * Top-level options for `screencheck()`.
 */
export interface ScreencheckOptions {
  /** Base URL of the web app (forwarded to screencap). */
  baseUrl?: string;
  /** Explicit URLs or PageTarget entries to capture (forwarded to screencap). */
  pages?: CaptureInput[];
  /** Auto-discovery settings (forwarded to screencap). */
  discover?: boolean | Partial<DiscoverOptions>;
  /** Output directory for screenshots and reports (default: "./screenshots"). */
  outDir?: string;
  /** Viewports to capture (forwarded to screencap). */
  viewports?: Array<ViewportConfig | keyof typeof VIEWPORT_PRESETS>;
  /** Full screencap options; merged with top-level capture shortcuts. */
  capture?: ScreencapOptions;
  /** Reuse an existing screencap CaptureResult instead of running screencap again. */
  captureResult?: CaptureResult;
  /** Path to an existing screencap `manifest.json` to review without re-capturing. */
  manifestPath?: string;
  /** Vision reviewer instance, built-in provider config, or `false` to run heuristics only. */
  reviewer?: VisionReviewer | VisionProviderConfig | false;
  /** Enable/configure deterministic local heuristic checks (default: true). */
  heuristics?: boolean | HeuristicOptions;
  /** Enable/configure cross-page and cross-viewport consistency checks (default: true). */
  consistency?: boolean | ConsistencyOptions;
  /** Custom visual guidelines or checks to enforce during vision review. */
  rules?: string[];
  /** Issue categories to exclude from the final result. */
  ignoreCategories?: IssueCategory[];
  /** Minimum severity that causes `result.passed` to be `false` (default: "major"). */
  failOn?: Severity | 'none';
  /** Maximum concurrent page reviews (default: 3). */
  concurrency?: number;
  /** Maximum number of screenshots to send to the vision reviewer (cost control). */
  maxReviewPages?: number;
  /** Slice tall PNGs vertically into tiles of at most this pixel height for vision review. */
  tileHeight?: number;
  /** Throw if no vision reviewer is configured and no API key env var is found (default: false). */
  requireReviewer?: boolean;
  /** Report output settings, or `false` to disable writing report files. */
  report?: boolean | ReportOptions;
  /** Optional progress callback. */
  onProgress?: (event: CheckProgressEvent) => void;
}

/**
 * Summary counts for a `CheckResult`.
 */
export interface CheckSummary {
  totalPages: number;
  totalScreenshots: number;
  totalIssues: number;
  bySeverity: Record<Severity, number>;
  byCategory: Partial<Record<IssueCategory, number>>;
  durationMs: number;
  tokenUsage?: TokenUsage;
}

/**
 * Paths of generated report files.
 */
export interface ReportPaths {
  json?: string;
  markdown?: string;
  html?: string;
}

/**
 * Complete result returned by `screencheck()`.
 */
export interface CheckResult {
  passed: boolean;
  issues: VisualIssue[];
  pageReviews: PageReview[];
  consistencyReviews: ConsistencyReview[];
  capture: CaptureResult;
  summary: CheckSummary;
  reportPaths?: ReportPaths;
}
