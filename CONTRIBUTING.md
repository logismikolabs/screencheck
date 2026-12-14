# Contributing to screencheck

Thank you for your interest in contributing to `screencheck`!

## Development Setup

1. Ensure Node.js `>= 20.0.0` is installed.
2. In the sibling `screencap` directory, run `npm install && npm run build`.
3. In `screencheck`, run:

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Publishing Note

`package.json` depends on `screencap` directly from its GitHub Release tarball (`screencap` v0.3.0), so installing `screencheck` needs no sibling checkout. For local sibling development, build `screencap` first and override that dependency temporarily (for example, `npm install ../screencap`, or set `"screencap": "file:../screencap"`), then restore the release tarball URL before committing. Before publishing `screencheck` to npm, publish `screencap` and update the dependency to a semver range (for example, `"^0.3.0"`).

## Adding a Vision Provider or Heuristic

- **Vision Providers:** Implement the `VisionReviewer` interface in `src/types.ts` (or extend `src/providers.ts`).
- **Heuristics:** Add deterministic checks in `src/heuristics.ts` with corresponding unit tests in `tests/`.
- **Style:** Never use em dashes (`U+2014`) in prose, comments, or documentation. Always run `npm run typecheck`, `npm run build`, and `npm test` before opening a PR.
