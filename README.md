<p align="center">
  <img src="./assets/social-preview.jpg" alt="screencheck by Logismiko Labs: Automated visual QA and consistency review for web apps" width="100%" />
</p>

# screencheck

> Automated visual QA and consistency review for web apps: captures every page with `screencap` and inspects screenshots via local heuristics and Vision LLMs.

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white" alt="TypeScript 7.0" />
  <img src="https://img.shields.io/badge/Powered_by-screencap-0D9488" alt="Powered by screencap" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-0D9488" alt="License: MIT" /></a>
  <a href="https://github.com/logismikolabs"><img src="https://img.shields.io/badge/by-Logismiko_Labs-0B1220?logo=github&logoColor=2DD4BF" alt="by Logismiko Labs" /></a>
  <a href="https://github.com/logismikolabs/screencheck/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/logismikolabs/screencheck/ci.yml?branch=main" alt="CI" /></a>
  <a href="https://github.com/logismikolabs/screencheck/releases"><img src="https://img.shields.io/github/v/release/logismikolabs/screencheck" alt="Latest release" /></a>
</p>

<p align="center">
  <a href="https://logismikolabs.github.io/screencheck/"><img src="https://img.shields.io/badge/Documentation-334155?style=for-the-badge" alt="Documentation" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Quick_Start-0F766E?style=for-the-badge" alt="Quick Start" /></a>
  <a href="#cli-reference"><img src="https://img.shields.io/badge/CLI_Reference-334155?style=for-the-badge" alt="CLI Reference" /></a>
  <a href="#api-reference"><img src="https://img.shields.io/badge/API_Reference-334155?style=for-the-badge" alt="API Reference" /></a>
</p>

`screencheck` is a TypeScript library and CLI that pairs [`screencap`](https://github.com/logismikolabs/screencap) with deterministic image heuristics and pluggable Vision LLM reviewers to catch layout bugs, blank screens, baseline regressions, and cross-page or cross-viewport inconsistencies.

---

## Features

- **Powered by `screencap`**: Auto-discovers pages via in-browser BFS link crawling and `sitemap.xml` / `robots.txt`, or reviews an existing `manifest.json` / `CaptureResult`.
- **Zero-Key Local Heuristics**: Pure-Node PNG/JPEG inspection detects blank or solid-color pages, exact SHA-256 duplicates, perceptual dHash near-duplicates (soft 404s / auth redirects), HTTP 4xx/5xx responses, capture failures, and dimension anomalies.
- **Baseline Visual Regression**: Compare screenshots against a `baselineDir` pixel-by-pixel and generate highlighted diff PNGs.
- **Pluggable Vision LLM Review**: Built-in `fetch`-based adapters for OpenAI (`OPENAI_API_KEY`), Anthropic (`ANTHROPIC_API_KEY`), and Gemini (`GEMINI_API_KEY` / `GOOGLE_API_KEY`), with exponential-backoff retries, token usage tracking, and custom `VisionReviewer` support.
- **Vertical Tiling for Tall Pages**: Automatically slices tall full-page PNGs into overlapping tiles (`tileHeight`) so Vision models do not miss small defects due to downscaling.
- **Cross-Page & Cross-Viewport Consistency**: Compares screenshots across pages at the same viewport (header/footer, typography, colors, spacing) and across viewports for the same URL (responsive breakage, mobile overflow).
- **CI Gate & Reports**: Writes JSON, Markdown, and standalone HTML reports and returns a pass/fail gate via `failOn`.

---

## How It Works

<p align="center">
  <img src="./assets/architecture.jpg" alt="screencheck pipeline: Capture, Heuristics, Vision Review, Report and Gate" width="100%" />
</p>

1. **Capture**: Runs `screencap` (or loads an existing `manifest.json` / `CaptureResult`).
2. **Heuristics**: Inspects captured images locally for blank pages, exact/dHash duplicates, HTTP errors, dimension anomalies, and optional baseline pixel diffs.
3. **Vision Review**: Runs concurrent per-page reviews (optionally tiled) plus batched `cross-page` and `cross-viewport` consistency reviews.
4. **Report & Gate**: Aggregates issues by severity (`critical`, `major`, `minor`, `info`), writes `screencheck-report.{json,md,html}`, and evaluates `failOn`.

---

## Installation

Install directly from the latest GitHub Release:

```bash
npm install https://github.com/logismikolabs/screencheck/releases/download/v0.1.0/screencheck-0.1.0.tgz
npx playwright install chromium
```

Or run directly from source:

```bash
git clone https://github.com/logismikolabs/screencheck.git
cd screencheck
npm install
npx playwright install chromium
npm run build
```

---

## Quick Start

### CLI

```bash
# Capture desktop + mobile screenshots and review with OpenAI
npx screencheck --url https://example.com --viewports desktop,mobile --provider openai --format json,markdown,html

# Run zero-key local heuristic checks only
npx screencheck --url https://example.com --heuristics-only

# Review an existing screencap manifest.json with baseline pixel diffing
npx screencheck --manifest ./screenshots/manifest.json --baseline ./baseline-screenshots --diff-dir ./diffs
```

### Programmatic API

```ts
import { screencheck } from 'screencheck';

const result = await screencheck({
  baseUrl: 'https://example.com',
  viewports: ['desktop', 'mobile'],
  outDir: './screenshots',
  reviewer: { provider: 'openai', model: 'gpt-4o-mini' },
  rules: ['Ensure primary CTA buttons are visible above the fold'],
  tileHeight: 2000,
  failOn: 'major',
  report: { formats: ['json', 'markdown', 'html'] },
});

if (!result.passed) {
  console.error(`Found ${result.summary.totalIssues} issue(s)`);
  process.exit(1);
}
```

Or pass a custom `VisionReviewer` against an existing `CaptureResult`:

```ts
import { reviewCaptures } from 'screencheck';

const result = await reviewCaptures(captureResult, {
  reviewer: {
    name: 'custom-reviewer',
    async reviewPage({ artifact, rules, region }) {
      return { issues: [], summary: 'Looks clean' };
    },
    async reviewConsistency({ scope, artifacts }) {
      return { issues: [] };
    },
  },
});
```

---

## CLI Reference

| Flag | Description | Default |
| --- | --- | --- |
| `-u, --url <url>` | Base URL of the web app | - |
| `-p, --pages <urls>` | Comma-separated URLs or relative paths (repeatable) | - |
| `-m, --manifest <path>` | Review an existing `screencap` `manifest.json` | - |
| `-o, --out <dir>` | Output directory for screenshots and reports | `./screenshots` |
| `-v, --viewports <list>` | Comma-separated presets (`desktop,tablet,mobile`) or `WxH` | `desktop` |
| `--max-pages <n>` | Maximum pages to discover | `100` |
| `--provider <name>` | Vision provider (`openai`, `anthropic`, `gemini`) | auto from env |
| `--model <name>` | Vision model override | provider default |
| `--base-url <url>` | Custom API base URL (for OpenAI-compatible endpoints) | provider default |
| `--rule <text>` | Custom visual rule to enforce (repeatable) | - |
| `--heuristics-only` | Run local heuristic checks only (skip vision review) | `false` |
| `--baseline <dir>` | Baseline screenshot directory for pixel-diff regression checks | - |
| `--diff-dir <dir>` | Output directory for visual diff PNGs | - |
| `--tile-height <px>` | Slice tall PNGs vertically for vision review | - |
| `--max-review-pages <n>` | Cap screenshots sent to the vision reviewer | unlimited |
| `--no-consistency` | Disable cross-page and cross-viewport consistency review | enabled |
| `--fail-on <severity>` | `critical`, `major`, `minor`, `info`, or `none` | `major` |
| `--format <list>` | Report formats (`json,markdown,html`) | `json,markdown` |
| `--concurrency <n>` | Max concurrent vision reviews | `3` |
| `--require-reviewer` | Fail if no vision reviewer or API key is available | `false` |
| `-h, --help` | Show help message | - |
| `--version` | Show version | - |

---

## API Reference

PNG primitives (`inspectImage`, `decodePngBuffer`, `encodePng`, `hammingDistance`, `comparePngImages`, `slicePngVertically`) are provided by [`pngtool`](https://github.com/logismikolabs/pngtool) and re-exported here, so existing imports keep working.

- `screencheck(options: ScreencheckOptions): Promise<CheckResult>`
- `reviewCaptures(capture: CaptureResult, options?): Promise<CheckResult>`
- `runHeuristics(capture: CaptureResult, options?): Promise<VisualIssue[]>`
- `createVisionReviewer(config: VisionProviderConfig): VisionReviewer`
- `parseVisionResponse(rawText: string): VisionReviewOutput`
- `resolveReviewer(reviewer?): VisionReviewer | null`
- `buildPageReviewPrompt(input: PageReviewInput): string`
- `buildConsistencyReviewPrompt(input: ConsistencyReviewInput): string`
- `inspectImage(filePath: string): Promise<ImageMetadata>`
- `decodePngBuffer(buffer: Buffer): DecodedPng | null`
- `encodePng(width: number, height: number, channels: 3 | 4, pixels: Uint8Array): Buffer`
- `hammingDistance(hashA: string, hashB: string): number`
- `comparePngImages(baselinePath, currentPath, diffOutPath?, threshold?): Promise<ImageDiffResult>`
- `slicePngVertically(filePath, outDir, maxTileHeight, overlap?): Promise<ImageTile[] | null>`
- `formatMarkdownReport(result: CheckResult): string`
- `formatHtmlReport(result: CheckResult, reportDir?: string): string`
- `writeReports(result: CheckResult, outDir: string, formats: ReportFormat[]): Promise<ReportPaths>`

---

## License

[MIT](./LICENSE) Copyright (c) 2026 [logismikolabs](https://github.com/logismikolabs)

---

<p align="center">
  <a href="https://github.com/logismikolabs">
    <img src="./assets/logismikolabs.jpg" alt="Logismiko Labs: Measured tools for shipping software." width="560" />
  </a>
</p>
<p align="center">
  Built and maintained by <a href="https://github.com/logismikolabs"><strong>Logismiko Labs</strong></a> · <a href="mailto:logismikolabs@gmail.com">logismikolabs@gmail.com</a>
</p>
