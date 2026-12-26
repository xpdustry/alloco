# Alloco

Single-node PaaS for web apps and game servers, built for the owner, friends and small communities on TypeScript, Bun 1.5 and Effect.

## Direction

- One node only (no clustering). Everything, Alloco included, runs in `containerd >= 2.0` + `runc` containers; the Docker engine is gone.
- Ships live consoles, file manager, YAML recipes, invites, automatic HTTPS and DNS (Caddy + Cloudflare), isolated networks, per-org budgets and roles, encrypted secrets, Git Dockerfile builds, local and S3 backups, and shareable file access.
- Everything the panel does should also be possible through HTTP, CLI and MCP.
- Pre-alpha: breaking changes are fine and compatibility shims are not wanted.
- Known gap: nested volumes are not supported yet.

## Map

- `packages/contract` (`@alloco/contract`): API endpoints, schemas, IDs, permissions, recipe format (`src/Api.ts`, `src/api/`, `src/RecipeFormat.ts`).
- `packages/core` (`@alloco/core`): locks/leases, fibers, events, crypto, HTTP, telemetry (`src/locks/Lease.ts`, `src/events/`, `src/fibers/`).
- `packages/worker` (`@alloco/worker`): contained archive and file mutation jobs (`src/Main.ts`, `src/WorkerJobs.ts`, `src/FileMutations.ts`).
- `packages/runtime` (`@alloco/runtime`): `containerd` engine, Linux networking, host FFI/quotas, consoles (`src/engine/LiveEngine.ts`, `src/net/NetworkRuntime.ts`, `src/host/LiveHost.ts`).
- `packages/server` (`@alloco/server`): node API, SQLite store, reconciler, domains/Caddy, backups, builds (`src/app/Main.ts`, `src/app/Assembly.ts`, `src/units/UnitReconciler.ts`).
- `packages/cli` (`@alloco/cli`): `alloco` CLI commands, credentials, port forwarding (`src/Commands.ts`, `src/ApiClient.ts`).
- `packages/mcp` (`@alloco/mcp`): MCP server, tools and bundled skills (`src/McpServer.ts`, `src/McpToolkit.ts`, `src/SkillFiles.ts`).
- `packages/panel` (`@alloco/panel`): `effect/ui` web panel and Playwright E2E suite (`src/App.ts`, `src/shell/screens.ts`, `e2e/`).
- `packages/labs` (`@alloco/labs`): fake node for dev/tests and live containerd labs (`src/ServeFake.ts`, `src/FakeNode.ts`, `src/containerd/`).
- Other roots: `recipes/` (built-in YAML recipes), `oxlint/` (custom rules in `plugin.ts`, wired in `.oxlintrc.json`), `scripts/` (`Build.ts`, `PrintVersion.ts`), `docker/` (`alloco.Dockerfile`, `gateway.Dockerfile`), `marketing/` (`screenshots.ts`), `.github/` (`workflows/ci.yaml`, `workflows/recipes.yaml`, `scripts/plan-ci.mjs`).

## Checks

| You changed                           | Run                                                                  | Covers & CI notes                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docs or any TS file                   | `bun run check:static`                                               | Format, recipe schema, oxlint, typecheck, fallow. CI `Static checks` (docs-only PRs run `format:check`).                                          |
| Any package code                      | `bun run check`                                                      | `check:static` + `bun run test` (unit tests + formal model checks `Decisions.formal.test.ts`, `RestoreDecision.formal.test.ts`). CI `Unit tests`. |
| Recipe schema (`@alloco/contract`)    | `bun run gen:api`                                                    | Regenerates `recipe.schema.json` (checked by `gen:api:check`).                                                                                    |
| Reconciler, races, archives           | `bun run test:deep`                                                  | Crash sweeps, property tests, reconciler schedules, archive fuzz. CI `Deep tests`.                                                                |
| Host quotas, firewall, permissions    | `sudo bun run test:root`                                             | Loop-mounted XFS quotas, firewall, ownership. Needs Linux root on a disposable VM. CI `Root`.                                                     |
| Engine, networking, installs, backups | `bun run test:containerd`                                            | Live containerd labs. Needs Linux root + containerd (`packages/labs/src/containerd/provision.sh`). CI `Labs`.                                     |
| Built-in recipes (`recipes/`)         | `bun run test:recipes`                                               | Live upstream recipe checks. Needs Linux root + containerd. CI `recipes.yaml` runs weekly and on release, not on PRs.                             |
| Panel UI (`packages/panel`)           | `bun run test:e2e` and `bun run build:panel && bun run check:bundle` | Playwright suite and bundle budgets. CI `Browser`.                                                                                                |
| Shell scripts (`*.sh`)                | `bun run lint:shell`                                                 | ShellCheck on tracked scripts. CI `Static checks`.                                                                                                |
| Test strength on a branch             | `bun run mutate --since origin/master`                               | `ox-mutator` on changed lines (or `-m <file>`). Local only; not run in CI.                                                                        |

## Rules

- Use Effect (`@effect/platform-bun`, `@effect/sql-sqlite-bun`) instead of raw platform APIs; wrap missing kernel or network calls in one small module.
- Make bugs unrepresentable (branded types, rank-2 leases like `packages/core/src/locks/Lease.ts`, distinct service tags, or an `oxlint` rule) instead of writing "callers must..." comments.
- Do not add compatibility shims unless asked.
- Verify runtime, networking, quota and UI changes for real (Boat VMs for Linux/containerd/quotas/networking, Playwright and screenshots for UI).
- Keep comments only for license headers, proven outside constraints (kernel, SQLite, upstream runtime or protocol), public API docs, or issue/RFC links; delete narration and alibis.
- Use plain, direct English in copy, errors and docs (write "does not have" or "cannot", not "holds no" or "takes none").

## Read more

- Panel UI: [packages/panel/AGENTS.md](packages/panel/AGENTS.md)
- Reconciler formal checks: [docs/agents/reconciler-verification.md](docs/agents/reconciler-verification.md)
- Skills vs repo notes: `.agents/skills/` ships to users via `packages/mcp/src/SkillFiles.ts`; keep repo-internal notes in `docs/agents/`.
