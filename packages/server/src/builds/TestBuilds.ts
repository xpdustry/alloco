import { Ids } from "@alloco/contract";
import * as VolumeStartLocks from "@alloco/core/locks/VolumeStartLocks.ts";
import * as BuildOutput from "@alloco/runtime/engine/BuildOutput.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as Secrets from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BuildDisks from "./BuildDisks.ts";
import * as BuildLogs from "./BuildLogs.ts";
import * as Builds from "./BuildService.ts";
import * as BuildSteps from "./BuildSteps.ts";
import * as FakeBuildKit from "./FakeBuildKit.ts";
import * as RegistryAuths from "./RegistryAuths.ts";

export const REPOSITORY = "https://github.com/acme/app";
const WORKER = "alloco/alloco:test";
/** Where the builds zone keeps its disks, as `.builds` under the node's volumes. */
export const VOLUMES = "/srv/alloco/volumes";

export const built = Effect.fn("TestBuilds.built")(function* (
  project: Ids.ProjectId,
  outcome?: "succeeded",
  createdAt = 0,
) {
  const id = yield* Ids.make("bld");
  const operation = yield* Ids.make("op");
  const commits = yield* CommitCoordinator;
  const done = outcome === "succeeded";
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.as(
        sql`
          INSERT INTO build
            (id, project_id, repository, ref, operation_id, actor, commit_sha, image_id,
              image_bytes, outcome, created_at, finished_at)
          VALUES (${id}, ${project}, ${REPOSITORY}, 'main', ${operation}, 'system',
            ${done ? "a".repeat(40) : null}, ${done ? `sha256:${"b".repeat(64)}` : null},
            ${done ? 1024 : null}, ${done ? "succeeded" : null}, ${createdAt},
            ${done ? createdAt + 1 : null})
        `,
        { result: undefined },
      ),
    ),
  );
  return id;
});

/** The one registry the test world's organisations sign in to, as `robot`. */
export const REGISTRY = "registry.example.test";
export const REGISTRY_PASSWORD = "registry-password-0123";

const registries = Layer.succeed(
  RegistryAuths.RegistryAuths,
  RegistryAuths.RegistryAuths.of({
    authsFor: () =>
      Effect.succeed({
        [REGISTRY]: { username: "robot", password: Redacted.make(REGISTRY_PASSWORD) },
      }),
  }),
);

export type Script = (
  resolved: Resolved,
) => Effect.Effect<Option.Option<{ readonly exitCode: number; readonly logs: string }>>;

const nothing: Script = () => Effect.succeedNone;

export type Decorate = (engine: EngineShape) => Effect.Effect<EngineShape>;

/** Rewires the build's step handlers, as a test stands in for a restart re-running one. */
export type Rewire = (
  steps: Readonly<Record<string, StepDefinitions.StepHandler>>,
) => Readonly<Record<string, StepDefinitions.StepHandler>>;

const zone = (
  script: Script,
  decorate: Decorate,
  cancelPoll: Duration.Input | undefined,
  rewire: Rewire,
) =>
  Builds.layer.pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.map(BuildSteps.BuildSteps, (steps) => ({ steps: rewire(steps.steps) })),
      ),
    ),
    Layer.provideMerge(
      BuildSteps.layer({ workerImage: WORKER, cancelPoll, checkHealth: Effect.void }).pipe(
        Layer.provide(registries),
      ),
    ),
    Layer.provideMerge(BuildDisks.layer({ volumesDir: VOLUMES })),
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(Layer.mergeAll(FakeBuildKit.layer, BuildLogs.layer, BuildOutput.layerNone)),
    Layer.provideMerge(Layer.mergeAll(Secrets.layer, VolumeStartLocks.layer, FakeHost.layer)),
    Layer.provideMerge(Layer.fresh(TestOps.workersOn)),
    Layer.provideMerge(Layer.effect(Engine, Effect.flatMap(Engine, decorate))),
    Layer.provideMerge(
      TestOps.scriptedWorkers((resolved) =>
        Effect.map(script(resolved), (scripted) =>
          Option.getOrElse(
            Option.orElse(scripted, () => FakeBuildKit.succeeded(resolved)),
            () => ({ exitCode: 0, logs: "" }),
          ),
        ),
      ),
    ),
  );

/** Boots the builds zone over a bootstrapped test world; pass a coarser `cancelPoll` when advancing `TestClock` by minutes. */
export const world = <A, E, R>(
  test: (world: TestAccess.World) => Effect.Effect<A, E, R>,
  script: Script = nothing,
  decorate: Decorate = Effect.succeed,
  cancelPoll?: Duration.Input,
  rewire: Rewire = (steps) => steps,
) =>
  TestAccess.world((seeded) =>
    Effect.gen(function* () {
      yield* (yield* FakeEngineControl).addImage(WORKER);
      yield* (yield* FakeHostControl).addDirectory(VOLUMES);
      return yield* test(seeded);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the per-test entry point over the seeded access world.
    }).pipe(Effect.provide(zone(script, decorate, cancelPoll, rewire))),
  );

export const settled = Effect.fn("TestBuilds.settled")(function* (operation: Ids.OperationId) {
  return yield* (yield* OperationRunner).awaitOperation(operation);
});
