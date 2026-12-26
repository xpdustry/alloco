# Alloco

A single-node PaaS for web apps and game servers, for the owner, friends and small communities. TypeScript, Bun 1.5, Effect, SQLite.

## Direction

- One node, not a cluster.
- Everything runs in containerd 2 with `runc`, Alloco included. The Docker engine is gone.
- What the panel can do, HTTP, the CLI and MCP can do too.
- Pre-alpha: breaking changes are fine. Do not add compatibility shims or migration fallbacks unless asked.

[README.md](README.md) has the features, install and known gaps.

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
| `recipes/`          | Built-in server recipes                                      |                                                                                 |
| `oxlint/`           | Our own lint rules, turned on in `.oxlintrc.json`            | `plugin.ts`                                                                     |
| `.agents/skills/`   | Skills that ship to users, so not for notes about this repo  |                                                                                 |

## Checks

A server is called a unit in the code and the API. CI picks the suites a PR needs in `.github/scripts/plan-ci.mjs`.

| You changed                                          | Run                                                                                                    | Needs                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Anything                                             | `bun run check:static`                                                                                 |                                                                 |
| Code                                                 | `bun run test`                                                                                         |                                                                 |
| The recipe format                                    | `bun run gen:api`                                                                                      |                                                                 |
| When a server starts or stops, or how a restore ends | `bun run test formal`. It tries every state in `*.formal.test.ts`, so add a new state to the model too |                                                                 |
| Reconciler, crash recovery, archives                 | `bun run test:deep`                                                                                    |                                                                 |
| Quotas, firewall, file ownership                     | `sudo env "PATH=$PATH" bun run test:root`                                                              | Root on a throwaway Linux VM                                    |
| Engine, networking, install, backups                 | `bun run test:containerd`                                                                              | The same, set up by `packages/labs/src/containerd/provision.sh` |
| A recipe                                             | `bun run test:recipes`                                                                                 | The same. CI runs it weekly and at a release, not on PRs        |
| The panel                                            | `bun run test:e2e`, `bun run build:panel && bun run check:bundle`                                      | Playwright browsers                                             |
| A shell script                                       | `bun run lint:shell`                                                                                   | ShellCheck                                                      |
| Logic whose tests you want to trust                  | `bun run mutate --since origin/master`                                                                 | Not in CI                                                       |

## Rules that no check enforces

- Use Effect and its Bun packages instead of raw platform APIs. Wrap a missing kernel or network call in one small module.
- When you want to write "callers must" or "do not remove", put it in a type (`packages/core/src/locks/Lease.ts`) or a lint rule instead.
- Fakes are not proof. Try runtime, quota and network changes on a real Linux VM, and panel changes in a browser, with screenshots.
- Comment only what code cannot say: a limit of the kernel, SQLite, a protocol or another outside tool, a public API description, or an issue link.
- Write plain, direct English: "does not have", not "holds no". An error says what failed and what to do next, one idea per sentence.
