# AGENTS.md

Guidelines for coding agents working in `home-repo-cli`.

## Overview

`home-repo-cli` is a Bun + TypeScript CLI for managing a declarative, sandbox-friendly Home Repo (`home-repo.yaml`, `AGENTS.md` / `CLAUDE.md`, `.gitignore`, child repo sync, shared `SKILL.md` sync, and `doctor` checks).

## Project Structure

- `src/index.ts` — CLI entrypoint (`#!/usr/bin/env node`)
- `src/cli.ts` — Commander program wiring
- `src/commands/` — Subcommands (`init`, `add`, `adopt`, `import`, `remove`, `sync`, `status`, `preflight`, `docs`, `skills`, `doctor`, `schema`), shared command helpers (`shared.ts`), and colocated command tests
- `src/core/` — Core logic (`config`, `git`, `gitignore`, `docs`, `skills`, `skills-import`) and colocated unit tests
- `src/utils/` — Path safety (`paths.ts`), filesystem error helpers (`fs.ts`), managed marker splicing (`markers.ts`), and bounded concurrency (`concurrency.ts`)
- `skills/home-repo/SKILL.md` — Agent Skill for operating a Home Repo with `home-repo-cli`
- `test/` — End-to-end and multi-repo integration tests using real local bare git repositories

## Commands

```bash
bun install      # Install exact-pinned dependencies
bun test         # Run all unit and integration tests (bun:test)
bun run check    # Run oxlint (--type-aware --type-check --deny-warnings) + oxfmt --check
bun run fmt      # Format all files with oxfmt
bun run build    # Bundle dist/index.js for Node/Bun
```

## Toolchain & Conventions

- **Runtime & Hooks**: `bun`, `hk`, `node`, and `pkl` are pinned in `mise.toml`. Git hooks (`pre-commit` / `pre-push`) are managed by `hk.pkl` (`oxlint --type-aware --type-check --deny-warnings` and `oxfmt`) via `hk install --mise`. Keep runtime code compatible with Node.js >= 24 standard APIs (`node:*`).
- **Exact dependency pinning**: Always install packages with exact versions (`bun add --exact` / `bun add -D --exact`).
- **Lint & Typecheck**: Handled together by `oxlint --type-aware --type-check` (`oxlint-tsgolint`) with Ultracite presets (`core`, `anti-slop`, `landmines`, `js-plugins`, `gdp`) plus `node` and `perf` rules. Do not weaken or disable rules to make checks pass.
- **Key code rules to follow**:
  - Prefer `const fn = (...) => ...` function expressions.
  - Omit explicit return type annotations on functions with bodies; rely on inference and pin contracts with typed variables or `satisfies` at return sites.
  - Avoid type assertions (`as`, except `as const`); validate external/I/O boundaries with `zod`.
  - Avoid narrative inline comments; express intent in code (TSDoc on exported public APIs and `WARNING:`/`SAFETY:` comments are allowed).
  - Never shell out with `sh`/interpolated strings or bare PATH commands in `spawn`; resolve executables explicitly and pass argument arrays.
  - Colocate unit tests beside their modules in `src/**/*.test.ts`; place cross-module E2E/integration tests in `test/*.test.ts`.
  - Do not use mocks or test doubles; test git workflows against temporary local bare git repositories.

## Verification

Before finishing any change, ensure all of the following pass with zero errors:

```bash
bun run fmt
bun run check
bun test
bun run build
```
