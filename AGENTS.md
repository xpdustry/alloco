# Alloco

A single-node PaaS for web apps and game servers, for the owner, friends and small communities. A server is called a unit in the code and the API.

## Direction

- One node, not a cluster.
- Everything runs in containerd 2 with `runc`, Alloco included.
- What the panel can do, HTTP, the CLI and MCP can do too.
- Pre-alpha: breaking changes are fine. Do not add compatibility shims or migration fallbacks unless asked.

## Map

| Where               | What it owns                                                 | Open first                                                                      |
| ------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `packages/contract` | API endpoints, schemas, IDs, permissions, recipe format      | `src/Api.ts`, `src/api/`, `src/RecipeFormat.ts`                                 |
| `packages/core`     | Locks and leases, fibers, events, crypto, logs and traces    | `src/locks/Lease.ts`, `src/events/`                                             |
| `packages/server`   | Node API, SQLite store, reconciler, domains, backups, builds | `src/app/Assembly.ts`, `src/units/UnitReconciler.ts`                            |
| `packages/runtime`  | containerd engine, Linux networking, quotas, consoles        | `src/engine/LiveEngine.ts`, `src/net/NetworkRuntime.ts`, `src/host/LiveHost.ts` |
| `packages/worker`   | File and archive jobs in their own container                 | `src/WorkerJobs.ts`                                                             |
| `packages/cli`      | The `alloco` command                                         | `src/Commands.ts`                                                               |
| `packages/mcp`      | MCP server and tools                                         | `src/McpServer.ts`, `src/McpToolkit.ts`                                         |
| `packages/panel`    | Web panel on `effect/ui`                                     | [packages/panel/AGENTS.md](packages/panel/AGENTS.md)                            |
| `packages/labs`     | Fake node for development and tests, labs on real containerd | `src/FakeNode.ts`, `src/containerd/`                                            |
| `oxlint/`           | Our own lint rules, turned on in `.oxlintrc.json`            | `plugin.ts`                                                                     |
| `.agents/skills/`   | Skills that ship to users                                    |                                                                                 |

## Checks

CI picks the suites a PR needs in `.github/scripts/plan-ci.mjs`.

| You changed                          | Run                                                                           | Needs                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Anything                             | `bun run check:static`                                                        |                                                                 |
| Code                                 | `bun run test`                                                                |                                                                 |
| The recipe format                    | `bun run gen:api`                                                             |                                                                 |
| Machine decisions and recovery       | Update the affected `*.model.test.ts` model and run `bun run test model.test` |                                                                 |
| Reconciler, crash recovery, archives | `bun run test:deep`                                                           |                                                                 |
| Quotas, firewall, file ownership     | `sudo env "PATH=$PATH" bun run test:root`                                     | Root on a throwaway Linux VM                                    |
| Engine, networking, install, backups | `bun run test:containerd`                                                     | The same, set up by `packages/labs/src/containerd/provision.sh` |
| A recipe                             | `bun run test:recipes`                                                        | The same. CI runs it weekly and at a release, not on PRs        |
| The panel                            | `bun run test:e2e`, `bun run build:panel && bun run check:bundle`             | Playwright browsers                                             |
| A shell script                       | `bun run lint:shell`                                                          | ShellCheck                                                      |
| Logic whose tests you want to trust  | `bun run mutate --since origin/master`                                        | Not in CI                                                       |

## Rules

- Use Effect and its Bun packages instead of raw platform APIs. Wrap a missing kernel or network call in one small module.
- When you want to write "callers must" or "do not remove", put it in a type (`packages/core/src/locks/Lease.ts`) or a lint rule instead.
- Do not add Markdown documents. What users need goes in the README, what agents need goes here, and everything else goes in the code or the PR.
- Fakes are not proof. Try runtime, quota and network changes on a real Linux VM, and panel changes in a browser, with screenshots.
- Comment only what code cannot say: a limit of the kernel, SQLite, a protocol or another outside tool, a public API description, or an issue link.
- Write plain, direct English: "does not have", not "holds no". An error says what failed and what to do next, one idea per sentence.

## Naming & services

- Name each server module after its domain or primary export, using plural nouns for collections and omitting `Service` (`Backups.ts`, `Units.ts`, `People.ts`). `Test*.ts` and `Fake*.ts` harnesses are exempt.
- Use `Context.Service` only for shared state, scoped lifetimes, one-time startup work, or replaceable ports (tag `"alloco/<domain>/<ClassName>"`). Infer `Shape` from `make` on single-implementation services; write an explicit `interface Shape` when there is a second implementation (including a disabled/no-op one) or a type invariant inference would lose.
- Stateless domain logic is a plain Effect module: top-level functions, or an `Effect.gen` factory yielded once per handler group (do not wrap functions in `Effect.succeed({...})`).
- Role suffixes: `<Domain>Steps.ts` for durable `OperationRunner` handlers in `StepRegistry.ts`, `<Domain>Rows.ts` for SQLite queries (`store/Rows.ts` is the generic decoder), `<Domain>Layer.ts` for layer wiring, and `*Guard.ts` for admission or safety checks. Keep `Machine.define` tables paired with their owner and `*.model.test.ts`.
- Server code calls a server a `Unit` and a user a `Person` / `People` (never `Server*` or `User*`). Alias colliding `@alloco/contract` namespaces `as Wire`. Check `oxlint/` path rules and `packages/labs/` imports when moving or renaming server files.
