# alloco

Single-node PaaS for game servers and web apps on Docker. Node 26, Effect 4.

## Workspace

- `packages/contract` (`@alloco/contract`): `/v1` `HttpApi`, prefixed UUIDv7 IDs, RFC 9457 Problems, and `VERSION` / `BUILDER_IMAGE` (`src/Version.ts`; `Dockerfiles.test.ts` checks `package.json`s, Dockerfiles, and `release.yaml`). `@alloco/contract/pure` has zero Effect/Node imports (panel-safe).
- `packages/server` (`@alloco/server`): single executable, run from `.ts` in development and bundled by `src/app/Bundle.ts` (esbuild) for the image (`BootProcess.test.ts` runs the bundle). `src/<zone>/` follows `.fallowrc.jsonc`'s acyclic zone ladder (`app/` is the composition root); cross-zone imports use `#<zone>/File.ts`.
- `packages/server/src/worker/contained/`: plain Node worker (`Schema` only, no Effect runtime) run inside offline, capability-less containers (`worker/AllocoWorker.ts`) for backups, seeds, file ops, and pinned `O_PATH` health probes. Git builds use rootless BuildKit (`builds/BuildKit.ts`).
- `packages/panel` (`@alloco/panel`): React 19 + Vite 8 + Tailwind 4 + React Compiler. Server calls go only through `src/api/` (`openapi-fetch`).
- `oxlint/`: custom oxlint rules loaded from `.ts`, each with unit tests.

## Commands

- `pnpm check`: format check, `gen:api:check`, type-aware lint (`effect-tsgo oxlint`), `tsrs` typecheck, fallow, and unit tests. Run before every commit. Keep `tsrs` and `oxlint` versions aligned with `@effect/tsgo`.
- `pnpm format`: oxfmt (code, imports, `package.json`, Tailwind classes).
- `pnpm gen:api`: regenerate and commit `packages/contract/openapi.json` after contract changes (`packages/panel/src/api/schema.d.ts` auto-regenerates and is untracked).
- `pnpm build:panel`, `pnpm serve:fake` (`admin` / `alloco-fake-admin`), `pnpm --filter @alloco/server serve`.
- `pnpm test`: fast unit tests (`node` + `dom`; runs inside `pnpm check`).
- `pnpm test:deep`: crash sweeps, property tests, model checks, and seeded archive fuzzing (run when touching store, ops, lifecycle crash paths, or worker archives).
- `pnpm test:root [--host] [--clean|--no-cache]`: privileged XFS/ACL/chattr unit tests (fails unless all `ROOT_ROWS` in `vitest.config.ts` run; `--host` as root on CI/VMs).
- `pnpm test:e2e`: Playwright smoke suite (`packages/panel/e2e/smoke.spec.ts`, desktop + phone).
- `pnpm test:docker [--host] [--jobs N] [--clean|--no-cache] [-- FILTER...]`: live DinD Docker labs (`*.docker.test.ts`; `--host` on a throwaway root VM for `Wake.docker.test.ts`'s reboot pair).
- `pnpm test:recipes [--host] [--clean|--no-cache] [-- FILTER...]`: live `recipes/*.yaml` tests (weekly CI, never on PRs).
- `pnpm fuzz:archives`: full-size archive fuzzer and directory-swap race.

## Conventions

- **Colocate by subsystem:** name folders after the feature or subsystem they own, never generic buckets (`lib/`, `utils/`, `helpers/`, `domain/`, `components/`, `hooks/`, `types/`, `models/`, `services/`, `handlers/`, `shared/`). Only design-system primitives live in `packages/panel/src/ui/`.
- **Comments & suppressions:** comment only verified external/protocol constraints, public API contracts, or invariants code cannot express. Every lint or TS suppression requires `-- <reason>`.
- **Bugfix commits:** add `Caught-by: types | lint | test | model | lab | review`.
