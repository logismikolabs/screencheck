#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { VIEWPORT_PRESETS, type ViewportConfig } from 'screencap';
import { screencheck } from './review.js';
import type {
  ReportFormat,
  ScreencheckOptions,
  Severity,
  VisionProviderName,
} from './types.js';

const HELP_TEXT = `
screencheck - Capture screenshots with screencap and review them for visual issues

Usage:
  screencheck --url <baseUrl> [options]
  screencheck --manifest <path> [options]

Options:
  -u, --url <url>                 Base URL of the web app
  -p, --pages <urls>              Comma-separated URLs or relative paths (repeatable)
  -m, --manifest <path>           Review an existing screencap manifest.json
  -o, --out <dir>                 Output directory for screenshots and reports (default: "./screenshots")
  -v, --viewports <list>          Comma-separated presets (desktop,tablet,mobile) or WxH (e.g. 1280x720)
      --max-pages <n>             Maximum pages to discover (default: 100)
      --provider <name>           Vision provider: openai | anthropic | gemini
      --model <name>              Vision model override
      --base-url <url>            Custom API base URL for the vision provider
      --rule <text>               Custom visual rule to enforce (repeatable)
      --heuristics-only           Run local heuristic checks only (skip vision review)
      --baseline <dir>            Baseline screenshot directory for pixel-diff regression checks
      --diff-dir <dir>            Output directory for visual diff PNGs
      --tile-height <px>          Slice tall PNGs vertically for vision review
      --max-review-pages <n>      Max screenshots to send to the vision reviewer
      --no-consistency            Disable cross-page and cross-viewport consistency review
      --fail-on <severity>        critical | major | minor | info | none (default: "major")
      --format <list>             Report formats: json,markdown,html (default: "json,markdown")
      --concurrency <n>           Max concurrent vision reviews (default: 3)
      --require-reviewer          Fail if no vision reviewer/API key is available
  -h, --help                      Show this help message
      --version                   Show version
`.trim();

function parseViewportToken(token: string): ViewportConfig | keyof typeof VIEWPORT_PRESETS {
  const trimmed = token.trim().toLowerCase();
  if (trimmed === 'desktop' || trimmed === 'tablet' || trimmed === 'mobile') {
    return trimmed;
  }
  const match = trimmed.match(/^(\d+)x(\d+)$/);
  if (!match) {
    throw new Error(
      `Invalid viewport "${token}". Expected desktop, tablet, mobile, or WxH (e.g. 1280x720).`,
    );
  }
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid viewport "${token}". Width and height must be positive.`);
  }
  return { name: `${width}x${height}`, width, height };
}

function parsePositiveInt(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${flag} must be a positive integer (got "${value}").`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer (got "${value}").`);
  }
  return parsed;
}

export async function parseCliArgs(argv: string[]): Promise<{
  help: boolean;
  version: boolean;
  options: ScreencheckOptions;
}> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      url: { type: 'string', short: 'u' },
      pages: { type: 'string', short: 'p', multiple: true },
      manifest: { type: 'string', short: 'm' },
      out: { type: 'string', short: 'o' },
      viewports: { type: 'string', short: 'v' },
      'max-pages': { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      'base-url': { type: 'string' },
      rule: { type: 'string', multiple: true },
      'heuristics-only': { type: 'boolean' },
      baseline: { type: 'string' },
      'diff-dir': { type: 'string' },
      'tile-height': { type: 'string' },
      'max-review-pages': { type: 'string' },
      'no-consistency': { type: 'boolean' },
      'fail-on': { type: 'string' },
      format: { type: 'string' },
      concurrency: { type: 'string' },
      'require-reviewer': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });

  if (values.help) {
    return { help: true, version: false, options: {} };
  }
  if (values.version) {
    return { help: false, version: true, options: {} };
  }

  const options: ScreencheckOptions = {};

  if (values.url) options.baseUrl = values.url;
  if (values.manifest) options.manifestPath = values.manifest;
  if (values.out) options.outDir = values.out;

  if (values.pages?.length) {
    options.pages = values.pages
      .flatMap((entry) => entry.split(','))
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (values.viewports) {
    options.viewports = values.viewports
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map(parseViewportToken);
  }

  if (values['max-pages']) {
    options.discover = {
      maxPages: parsePositiveInt(values['max-pages'], '--max-pages'),
    };
  }

  if (values['heuristics-only']) {
    if (values.provider || values.model || values['base-url']) {
      throw new Error(
        '--heuristics-only cannot be combined with --provider, --model, or --base-url.',
      );
    }
    options.reviewer = false;
  } else if (values.provider || values.model || values['base-url']) {
    let provider = values.provider?.toLowerCase();
    if (!provider) {
      if (process.env.OPENAI_API_KEY) provider = 'openai';
      else if (process.env.ANTHROPIC_API_KEY) provider = 'anthropic';
      else if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) provider = 'gemini';
      else {
        throw new Error(
          '--model or --base-url was specified without --provider, and no API key env var was found.',
        );
      }
    }
    if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini') {
      throw new Error(`Invalid --provider "${values.provider}". Use openai, anthropic, or gemini.`);
    }
    options.reviewer = {
      provider: provider as VisionProviderName,
      model: values.model,
      baseUrl: values['base-url'],
    };
  }

  if (values['diff-dir'] && !values.baseline) {
    throw new Error('--diff-dir requires --baseline to compare against.');
  }
  if (values.baseline || values['diff-dir']) {
    options.heuristics = {
      baselineDir: values.baseline,
      diffDir: values['diff-dir'],
    };
  }

  if (values['tile-height']) {
    options.tileHeight = parsePositiveInt(values['tile-height'], '--tile-height');
  }

  if (values['max-review-pages']) {
    options.maxReviewPages = parsePositiveInt(values['max-review-pages'], '--max-review-pages');
  }

  if (values.rule?.length) {
    options.rules = values.rule;
  }

  if (values['no-consistency']) {
    options.consistency = false;
  }

  if (values['fail-on']) {
    const failOn = values['fail-on'].toLowerCase();
    if (
      failOn !== 'critical' &&
      failOn !== 'major' &&
      failOn !== 'minor' &&
      failOn !== 'info' &&
      failOn !== 'none'
    ) {
      throw new Error(`Invalid --fail-on "${values['fail-on']}".`);
    }
    options.failOn = failOn as Severity | 'none';
  }

  if (values.format) {
    const formats = values.format
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const f of formats) {
      if (f !== 'json' && f !== 'markdown' && f !== 'html') {
        throw new Error(`Invalid --format "${f}". Expected json, markdown, or html.`);
      }
    }
    options.report = {
      dir: values.out,
      formats: formats as ReportFormat[],
    };
  }

  if (values.concurrency) {
    options.concurrency = parsePositiveInt(values.concurrency, '--concurrency');
  }

  if (values['require-reviewer']) {
    options.requireReviewer = true;
  }

  return { help: false, version: false, options };
}

async function main(): Promise<void> {
  const { help, version, options } = await parseCliArgs(process.argv.slice(2));

  if (help) {
    console.log(HELP_TEXT);
    return;
  }

  if (version) {
    const pkgPath = path.resolve(import.meta.dirname, '..', 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: string };
    console.log(pkg.version ?? '0.0.0');
    return;
  }

  if (!options.baseUrl && !options.pages?.length && !options.manifestPath) {
    console.error('Error: Provide --url, --pages, or --manifest.\n');
    console.error(HELP_TEXT);
    process.exitCode = 1;
    return;
  }

  const result = await screencheck({
    ...options,
    onProgress: (ev) => {
      const prefix = `[${ev.phase} ${ev.completed}/${ev.total}]`;
      if (ev.status === 'error') {
        console.error(`${prefix} ERROR ${ev.detail ?? ''}: ${ev.error ?? ''}`);
      } else {
        console.log(`${prefix} ${ev.detail ?? ''}`);
      }
    },
  });

  console.log('');
  console.log(
    `Screencheck ${result.passed ? 'PASSED' : 'FAILED'}: ${result.summary.totalIssues} issue(s) across ${result.summary.totalScreenshots} screenshot(s) (${result.summary.totalPages} page(s)).`,
  );
  if (result.reportPaths) {
    for (const [fmt, filePath] of Object.entries(result.reportPaths)) {
      if (filePath) console.log(`Report (${fmt}): ${filePath}`);
    }
  }

  if (!result.passed) {
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
