# ADR 0001: pnpm monorepo, internal source packages, pinned stack

- Status: accepted
- Date: 2026-12-20

## Context

The system has three runtimes (web, API and worker) that must share DTOs, state machines and
ingestion logic without drifting. The specification asks for explicit package boundaries, strict
TypeScript, pinned versions and a committed lockfile.

## Decision

- **Workspace:** pnpm 10 workspace. `onlyBuiltDependencies` lists the only packages allowed to run
  install scripts (Prisma and esbuild).
- **Internal packages as TypeScript source:** internal packages (`@cie/*`) export TypeScript
  source, not build output.
  - Vite, Vitest and tsx consume the source directly.
  - The API's production build bundles the workspace packages with tsup.
  - This avoids build-order coupling and stale `dist/` folders during development.
- **Module system:** ESM everywhere. `moduleResolution: "Bundler"`, `strict` and
  `noUncheckedIndexedAccess` are on in every package.
- **Pinned versions:** we use the newest release of the previous major line wherever a new major has
  not been checked against the rest of the stack:
  - TypeScript 5.9 (typescript-eslint supports `<6.1`)
  - Prisma 6.19
  - Vite 7 with Vitest 3.2
  - ESLint 9
  - pnpm 10

  Fastify 5, React 19 and Zod 4 are current majors.
- **Package boundaries:**
  - `contracts`: DTOs, error codes and state machines. No I/O.
  - `ingestion`: pure parsing, redaction and segmentation. It writes to an injected `IngestionSink`.
  - `db`: Prisma schema and migrations, plus the tenant-scoped data access.
  - `observability`: logging and correlation.
  - `evals`: synthetic data and, later, scoring.
  - Apps compose these packages and own HTTP and UI concerns only.

## Consequences

- No package depends on Prisma except `db`, so parsing and redaction are unit-testable without a database.
- Upgrading to TypeScript 7, Prisma 7 or Vite 8 later is a deliberate, separate change.
- A consumer outside the workspace cannot import internal packages without a bundler. That is
  acceptable for an application monorepo.
