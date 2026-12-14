import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screencheck } from '../src/review.js';
import type { VisionReviewer } from '../src/types.js';

let server: Server;
let baseUrl: string;
const tempDirs: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Home</title></head>
          <body style="font-family: sans-serif; padding: 40px; background: #f8fafc;">
            <nav><a href="/about">About</a> | <a href="/blank">Blank</a></nav>
            <h1>Welcome Home</h1>
            <p>Main landing page content.</p>
          </body>
        </html>`);
      return;
    }
    if (url === '/about') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>About</title></head>
          <body style="font-family: sans-serif; padding: 40px; background: #0f172a; color: #f8fafc;">
            <nav><a href="/">Home</a></nav>
            <h1>About Us</h1>
            <p>Information about our product.</p>
          </body>
        </html>`);
      return;
    }
    if (url === '/blank') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="margin:0;background:#ffffff;"></body></html>`);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('screencheck e2e', () => {
  it('discovers pages via screencap, detects blank page heuristic, and runs vision review', async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), 'screencheck-e2e-'));
    tempDirs.push(outDir);

    const mockReviewer: VisionReviewer = {
      name: 'e2e-mock',
      async reviewPage({ artifact }) {
        return {
          summary: `Reviewed ${artifact.url}`,
          usage: { promptTokens: 100, completionTokens: 25, totalTokens: 125 },
          issues: [],
        };
      },
      async reviewConsistency({ scope }) {
        if (scope === 'cross-page') {
          return {
            usage: { promptTokens: 150, completionTokens: 40, totalTokens: 190 },
            issues: [
              {
                severity: 'minor',
                category: 'inconsistency',
                title: 'Theme mismatch between Home and About',
                description: 'Home uses light background while About uses dark background.',
                affectedPages: [`${baseUrl}/`, `${baseUrl}/about`],
              },
            ],
          };
        }
        return { issues: [] };
      },
    };

    const result = await screencheck({
      baseUrl,
      outDir,
      viewports: ['desktop'],
      reviewer: mockReviewer,
      failOn: 'critical',
      report: { dir: outDir, formats: ['json', 'markdown', 'html'] },
    });

    expect(result.capture.screenshots.length).toBeGreaterThanOrEqual(3);
    expect(result.issues.some((i) => i.category === 'blank-page')).toBe(true);
    expect(result.issues.some((i) => i.category === 'inconsistency')).toBe(true);
    expect(result.passed).toBe(false); // blank-page is critical
    expect(result.summary.tokenUsage?.totalTokens).toBeGreaterThan(0);
    expect(result.reportPaths?.html).toBeTruthy();
  }, 60_000);
});
