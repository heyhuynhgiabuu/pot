# Contributing to Pot

Thank you for your interest in contributing to Pot.

## Prerequisites

- **Node.js `>=24.24.0 <25` or `>=26.15.1`** (TypeScript runs directly via Node's built-in type stripping)
- **Supported OS:**
  - macOS Apple Silicon (`arm64`, uses `krun`)
  - Linux `x64` (read-write `/dev/kvm` + glibc 2.36+, or QEMU 7.2+)
  - Linux `arm64` (QEMU 7.2+)
  - Windows is not supported yet.

## Development Setup

```sh
git clone https://github.com/heyhuynhgiabuu/pot.git
cd pot
npm ci --ignore-scripts
npm run dev -- --faux
```

`npm run dev -- --faux` starts the local dev server on `http://127.0.0.1:8789` with a fake model provider — no API keys or paid model calls required.

## Checks and Tests

Run these before opening a pull request:

```sh
npm run format                     # Format and fix lint issues with Biome
npm run check                      # Biome + import-layer check + tsc (server, test, web)
npm run build:ui                   # Build the React UI bundle
node scripts/ui-budget.ts          # Verify UI bundle size budgets
npm test                           # Full test suite (faux provider + fake clock; skips VM tests)
PI_BOT_VM_TESTS=1 npm run test:vm  # Real Gondolin micro-VM tests (requires krun or QEMU + guest image)
```

## Architecture & Coding Conventions

Read [`AGENTS.md`](AGENTS.md) before making code changes. Key rules:

- **Erasable TypeScript only** (no `enum`, `namespace`, or parameter properties); top-level imports with `.ts` extensions; no `any`.
- **Import layering** (`scripts/check-imports.ts`): `src/shared/` imports nothing outside `src/shared/` and no `node:*`; `src/sandbox/` never imports `src/core/` or `src/web/`; `src/core/` never imports `src/web/`; `web/src/` imports runtime values only from `src/shared/`.
- **Web UI security:** No `innerHTML`, `dangerouslySetInnerHTML`, or inline `style={}` (CSP enforces `style-src 'self'`).
- **Dependencies:** Do not add or upgrade dependencies without discussing first; all dependencies use exact version pins and `--ignore-scripts`.
- **Tests:** Every new behavior or bug fix should include a `node:test` test that fails when the behavior breaks.

## Pull Requests

- Keep PRs focused on a single concern with a clear description and test plan.
- Make sure `npm run check`, `npm run build:ui`, and `npm test` all exit `0`.
