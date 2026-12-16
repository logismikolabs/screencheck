import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CheckResult, ReportFormat, ReportPaths, Severity, VisualIssue } from './types.js';

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  major: 1,
  minor: 2,
  info: 3,
};

const SEVERITY_LABELS: Record<Severity, string> = {
  critical: 'CRITICAL',
  major: 'MAJOR',
  minor: 'MINOR',
  info: 'INFO',
};

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeMarkdown(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/([`*_{}\[\]()#+\-.!|>~<])/g, '\\$1')
    .replace(/\r?\n/g, ' ');
}

function safeImageSource(screenshotPath: string | undefined, reportDir: string | undefined): string | undefined {
  if (!screenshotPath) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(screenshotPath)) return undefined;
  const normalized = screenshotPath.replaceAll('\\', '/');
  const rel = reportDir ? path.relative(reportDir, screenshotPath).replaceAll('\\', '/') : normalized;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel;
}

function sortIssues(issues: VisualIssue[]): VisualIssue[] {
  return [...issues].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/**
 * Render a CheckResult as a human-readable Markdown report.
 */
export function formatMarkdownReport(result: CheckResult): string {
  const lines: string[] = [];
  const status = result.passed ? 'PASSED' : 'FAILED';
  lines.push(`# Screencheck Visual QA Report (${status})`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- **Status:** ${status}`);
  lines.push(`- **Pages Checked:** ${result.summary.totalPages}`);
  lines.push(`- **Screenshots Analyzed:** ${result.summary.totalScreenshots}`);
  lines.push(`- **Total Issues:** ${result.summary.totalIssues}`);
  lines.push(
    `- **Severity Breakdown:** critical=${result.summary.bySeverity.critical}, major=${result.summary.bySeverity.major}, minor=${result.summary.bySeverity.minor}, info=${result.summary.bySeverity.info}`,
  );
  lines.push(`- **Duration:** ${(result.summary.durationMs / 1000).toFixed(2)}s`);
  if (result.summary.tokenUsage) {
    lines.push(
      `- **Token Usage:** ${result.summary.tokenUsage.totalTokens} total (${result.summary.tokenUsage.promptTokens} prompt, ${result.summary.tokenUsage.completionTokens} completion)`,
    );
  }
  lines.push('');

  const sorted = sortIssues(result.issues);
  if (sorted.length === 0) {
    lines.push('## Issues');
    lines.push('');
    lines.push('No visual issues or inconsistencies detected.');
    lines.push('');
  } else {
    lines.push('## Issues');
    lines.push('');
    for (const issue of sorted) {
      lines.push(`### [${SEVERITY_LABELS[issue.severity]}] ${escapeMarkdown(issue.title)}`);
      lines.push('');
      lines.push(`- **Category:** \`${issue.category}\` (${issue.source})`);
      if (issue.pageUrl) lines.push(`- **Page:** ${escapeMarkdown(issue.pageUrl)}`);
      if (issue.viewport) lines.push(`- **Viewport:** ${escapeMarkdown(issue.viewport)}`);
      if (issue.affectedPages?.length) {
        lines.push(
          `- **Affected Pages:** ${issue.affectedPages.map((p) => escapeMarkdown(p)).join(', ')}`,
        );
      }
      if (issue.affectedViewports?.length) {
        lines.push(
          `- **Affected Viewports:** ${issue.affectedViewports.map((v) => escapeMarkdown(v)).join(', ')}`,
        );
      }
      if (issue.screenshotPath) {
        lines.push(`- **Screenshot:** ${escapeMarkdown(issue.screenshotPath)}`);
      }
      lines.push('');
      lines.push(escapeMarkdown(issue.description));
      if (issue.suggestion) {
        lines.push('');
        lines.push(`**Suggestion:** ${escapeMarkdown(issue.suggestion)}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Render a CheckResult as a standalone HTML report.
 */
export function formatHtmlReport(result: CheckResult, reportDir?: string): string {
  const statusText = result.passed ? 'PASSED' : 'FAILED';
  const statusClass = result.passed ? 'badge-pass' : 'badge-fail';
  const sorted = sortIssues(result.issues);

  const issueCards =
    sorted.length === 0
      ? '<p class="empty">No visual issues or inconsistencies detected.</p>'
      : sorted
          .map((issue) => {
            const relImg = safeImageSource(issue.screenshotPath, reportDir);
            const metaParts = [
              `<span><strong>Category:</strong> ${escapeHtml(issue.category)}</span>`,
              `<span><strong>Source:</strong> ${escapeHtml(issue.source)}</span>`,
            ];
            if (issue.pageUrl) {
              metaParts.push(`<span><strong>Page:</strong> ${escapeHtml(issue.pageUrl)}</span>`);
            }
            if (issue.viewport) {
              metaParts.push(
                `<span><strong>Viewport:</strong> ${escapeHtml(issue.viewport)}</span>`,
              );
            }
            return `<article class="issue-card sev-${escapeHtml(issue.severity)}">
  <div class="issue-header">
    <span class="sev-badge sev-${escapeHtml(issue.severity)}">${escapeHtml(SEVERITY_LABELS[issue.severity])}</span>
    <h3>${escapeHtml(issue.title)}</h3>
  </div>
  <div class="meta">${metaParts.join(' ')}</div>
  <p>${escapeHtml(issue.description)}</p>
  ${issue.affectedPages?.length ? `<p class="affected"><strong>Affected pages:</strong> ${escapeHtml(issue.affectedPages.join(', '))}</p>` : ''}
  ${issue.affectedViewports?.length ? `<p class="affected"><strong>Affected viewports:</strong> ${escapeHtml(issue.affectedViewports.join(', '))}</p>` : ''}
  ${issue.suggestion ? `<p class="suggestion"><strong>Suggestion:</strong> ${escapeHtml(issue.suggestion)}</p>` : ''}
  ${relImg ? `<details><summary>Screenshot</summary><img src="${escapeHtml(relImg)}" alt="${escapeHtml(issue.title)}" loading="lazy" /></details>` : ''}
</article>`;
          })
          .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Screencheck Visual QA Report</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 1040px; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.5; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; border-bottom: 1px solid #cbd5e1; padding-bottom: 1rem; }
    .badge-pass { background: #16a34a; color: #fff; padding: 0.3rem 0.75rem; border-radius: 999px; font-weight: 600; }
    .badge-fail { background: #dc2626; color: #fff; padding: 0.3rem 0.75rem; border-radius: 999px; font-weight: 600; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.75rem; margin: 1.5rem 0; }
    .stat { border: 1px solid #cbd5e1; border-radius: 8px; padding: 0.75rem 1rem; }
    .stat strong { display: block; font-size: 1.4rem; }
    .issue-card { border: 1px solid #cbd5e1; border-left-width: 5px; border-radius: 8px; padding: 1rem; margin-bottom: 1rem; }
    .issue-card.sev-critical { border-left-color: #dc2626; }
    .issue-card.sev-major { border-left-color: #ea580c; }
    .issue-card.sev-minor { border-left-color: #ca8a04; }
    .issue-card.sev-info { border-left-color: #2563eb; }
    .issue-header { display: flex; align-items: center; gap: 0.6rem; }
    .issue-header h3 { margin: 0; font-size: 1.05rem; }
    .sev-badge { font-size: 0.72rem; font-weight: 700; padding: 0.15rem 0.5rem; border-radius: 4px; color: #fff; }
    .sev-badge.sev-critical { background: #dc2626; }
    .sev-badge.sev-major { background: #ea580c; }
    .sev-badge.sev-minor { background: #ca8a04; }
    .sev-badge.sev-info { background: #2563eb; }
    .meta { display: flex; flex-wrap: wrap; gap: 0.75rem; font-size: 0.85rem; opacity: 0.85; margin: 0.5rem 0; }
    .suggestion { background: rgba(37, 99, 235, 0.08); padding: 0.5rem 0.75rem; border-radius: 6px; }
    details img { max-width: 100%; border: 1px solid #cbd5e1; border-radius: 6px; margin-top: 0.5rem; }
  </style>
</head>
<body>
  <header>
    <h1>Screencheck Visual QA Report</h1>
    <span class="${statusClass}">${statusText}</span>
  </header>
  <section class="stats">
    <div class="stat"><span>Pages</span><strong>${result.summary.totalPages}</strong></div>
    <div class="stat"><span>Screenshots</span><strong>${result.summary.totalScreenshots}</strong></div>
    <div class="stat"><span>Total Issues</span><strong>${result.summary.totalIssues}</strong></div>
    <div class="stat"><span>Critical</span><strong>${result.summary.bySeverity.critical}</strong></div>
    <div class="stat"><span>Major</span><strong>${result.summary.bySeverity.major}</strong></div>
    <div class="stat"><span>Minor</span><strong>${result.summary.bySeverity.minor}</strong></div>
    ${result.summary.tokenUsage ? `<div class="stat"><span>Tokens</span><strong>${result.summary.tokenUsage.totalTokens}</strong></div>` : ''}
  </section>
  <section>
    <h2>Findings</h2>
    ${issueCards}
  </section>
</body>
</html>`;
}

/**
 * Write requested report formats (`json`, `markdown`, `html`) to `outDir`.
 */
export async function writeReports(
  result: CheckResult,
  outDir: string,
  formats: ReportFormat[],
): Promise<ReportPaths> {
  await mkdir(outDir, { recursive: true });
  const paths: ReportPaths = {};

  if (formats.includes('json')) {
    const jsonPath = path.join(outDir, 'screencheck-report.json');
    await writeFile(jsonPath, JSON.stringify(result, null, 2), 'utf8');
    paths.json = jsonPath;
  }
  if (formats.includes('markdown')) {
    const mdPath = path.join(outDir, 'screencheck-report.md');
    await writeFile(mdPath, formatMarkdownReport(result), 'utf8');
    paths.markdown = mdPath;
  }
  if (formats.includes('html')) {
    const htmlPath = path.join(outDir, 'screencheck-report.html');
    await writeFile(htmlPath, formatHtmlReport(result, outDir), 'utf8');
    paths.html = htmlPath;
  }

  return paths;
}
