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

`package.json` depends on `screencap` (v0.1.0) and `pngtool` (v0.1.0) directly from their GitHub Release tarballs, so installing `screencheck` needs no sibling checkout. The PNG primitives in `src/image.ts` are a re-export shim over `pngtool`; edit the codec, hashing, diffing, and tiling code in the `pngtool` repo. For local sibling development, build `screencap` and `pngtool` first and override those dependencies temporarily (for example, `npm install ../screencap ../pngtool`, or set `"file:../screencap"` / `"file:../pngtool"`), then restore the release tarball URLs before committing. Before publishing `screencheck` to npm, publish `screencap` and `pngtool` and update the dependencies to semver ranges (for example, `"^0.1.0"` and `"^0.1.0"`).

## Adding a Vision Provider or Heuristic

- **Vision Providers:** Implement the `VisionReviewer` interface in `src/types.ts` (or extend `src/providers.ts`).
- **Heuristics:** Add deterministic checks in `src/heuristics.ts` with corresponding unit tests in `tests/`.
- **Style:** Never use em dashes (`U+2014`) in prose, comments, or documentation. Always run `npm run typecheck`, `npm run build`, and `npm test` before opening a PR.
