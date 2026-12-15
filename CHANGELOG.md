# Changelog

All notable changes to this project will be documented in this file.

## 0.1.1 - 2026-12-15

- Extracted the pure-Node PNG primitives (decode/encode, inspection, dHash, pixel diffing, vertical tiling) into the new [`pngtool`](https://github.com/logismikolabs/pngtool) package (v0.1.0), distributed as a GitHub Release tarball like `screencap`.
- `src/image.ts` is now a re-export shim over `pngtool`; the public API and all signatures are unchanged.

## 0.1.0 - 2026-12-14

- Initial release of `screencheck`.
- Integrated `screencap` for page discovery and multi-viewport screenshot capture.
- Added deterministic local heuristics (blank pages, exact and near-duplicate pages via dHash, baseline visual regression diffing, HTTP errors, capture failures, and dimension anomalies).
- Added pluggable `VisionReviewer` interface with built-in OpenAI, Anthropic, and Gemini providers, retry/backoff, token usage tracking, and vertical image tiling for tall full-page screenshots.
- Added JSON, Markdown, and standalone HTML report generators and the `screencheck` CLI.
