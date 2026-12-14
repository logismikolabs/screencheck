# Changelog

All notable changes to this project will be documented in this file.

## 0.1.0 - 2026-12-14

- Initial release of `screencheck`.
- Integrated `screencap` for page discovery and multi-viewport screenshot capture.
- Added deterministic local heuristics (blank pages, exact and near-duplicate pages via dHash, baseline visual regression diffing, HTTP errors, capture failures, and dimension anomalies).
- Added pluggable `VisionReviewer` interface with built-in OpenAI, Anthropic, and Gemini providers, retry/backoff, token usage tracking, and vertical image tiling for tall full-page screenshots.
- Added JSON, Markdown, and standalone HTML report generators and the `screencheck` CLI.
