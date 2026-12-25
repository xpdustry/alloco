# Alloco Agent Guidelines

Alloco is a single-node PaaS for web apps and game servers built on TypeScript, Bun 1.5, and Effect.

## Stack & Workspace

- **Runtime:** Bun 1.5, Effect, SQLite (`@effect/sql-sqlite-bun`), `containerd >= 2.0` + `runc`, Alloco Linux networking (`nftables`, policy routing, bridges, embedded DNS), ext4/XFS project quotas, and an `effect/ui` web panel.
- **Packages:** `@alloco/contract` (API endpoints, schemas, IDs, permissions, recipe format; `bun run gen:api` updates `recipe.schema.json`), `@alloco/core` (locks/leases, fibers, events, crypto, telemetry), `@alloco/worker` (contained file/archive jobs), `@alloco/runtime` (`containerd` engine, `net/`, host FFI/quotas, consoles), `@alloco/server` (node API, SQLite store, reconciler, domains/Caddy, backups, builds, `Main.ts`/`Cli.ts`/`Boot.ts`), `@alloco/cli`, `@alloco/mcp`, `@alloco/panel`, and `@alloco/labs` (fake node and containerd labs).
- **Checks:** `bun run check:static` (format, recipe schema, oxlint, typecheck, fallow), `bun run test`, `bun run check`, `bun run build`, `bun run build:binary`, and `bun run check:bundle`.

## Core Engineering Rules

- **Use Effect, never raw platform escapes:** Prefer `@effect/platform-bun` (`BunHttpServer`, `BunHttpClient`, `BunFileSystem`, `BunPath`, `BunChildProcessSpawner`, `BunRuntime`) and `@effect/sql-sqlite-bun` over raw globals or Node APIs. When an Effect Bun module lacks a kernel or network capability, wrap the Bun or `node:*` API in one small module.
- **Make bugs unrepresentable:** Whenever you feel the urge to write `"callers must..."`, `"only call after..."`, `"never call inside..."`, or `"do not remove"`, stop. Encode the invariant in the type system (branded proofs, rank-2 lifetime leases like `packages/core/src/locks/Lease.ts`, distinct service tags, typed descriptors) or an `oxlint` rule, then delete the comment.
- **No unnecessary compatibility shims:** Alloco is pre-alpha. Do not preserve legacy wire shapes, error strings, or migration fallbacks unless explicitly requested.
- **Verify realistically:** Unit tests and fakes are necessary but not sufficient for runtime, filesystem, quota, networking, or UI changes. Verify real behavior (Boat VMs for Linux/containerd/quotas/networking, Playwright + screenshots for UI).

## Prose & Comment Rules

Comments are a last resort, not a default. Follow [docs/agents/no-comments.md](docs/agents/no-comments.md) on every diff.

1. **Delete narration and alibis:** Never describe what the next line or type signature already says. Never write file-header essays (only keep a short header when the file owns a non-obvious external protocol or crash-recovery invariant).
2. **Keep only proven external constraints:** Comments survive only for (a) license headers, (b) non-obvious behavior forced by the Linux kernel, SQLite, an upstream runtime, or a protocol we cannot reshape, (c) public API contract docs (OpenAPI/CLI), or (d) issue/RFC links for constraints code cannot express.
3. **Plain, direct English everywhere:** Write `"does not have"`, `"cannot"`, `"returns null"`. Never use literary negation or stylized compression (`"holds no"`, `"takes none"`, `"names no"`, `"answers no"`, `"holds no such"`, stacked-colon riddles).
4. **Clear operator & agent copy:** Error messages, error `_tag`s / `code`s, OpenAPI descriptions, and CLI help should state one clear idea per sentence so both humans and agents know what failed and what to do next.
5. **Audit suppressions:** Every `oxlint-disable` requires a concrete reason (`alloco/require-suppression-reason`). Never suppress a correctness or safety rule—fix the code instead.

## Panel Guidelines

For UI work, also read [packages/panel/AGENTS.md](packages/panel/AGENTS.md). Keep shipped user-facing MCP skills strictly in `.agents/skills/` (bundled into the CLI/node image by `SkillFiles.ts`); keep repo-internal agent docs under `docs/agents/`.
