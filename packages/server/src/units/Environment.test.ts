import { FileMode, type Ids } from "@alloco/contract";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { ContainerId, type EnvValue } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { SqlError } from "effect/sql";
import * as Str from "effect/String";

import * as Environment from "#catalog/Environment.ts";
import { Projects } from "#catalog/ProjectService.ts";
import { Units } from "#catalog/UnitService.ts";
import { Variables } from "#catalog/VariableService.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { Recipes } from "#recipes/RecipeService.ts";
import * as RecipeSteps from "#recipes/RecipeSteps.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as TestLifecycle from "./TestLifecycle.ts";

const LIMITS = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 };
const KEYS = ["LEVEL", "MODE", "PASSWORD", "SHARED", "TOKEN"] as const;

const RECIPE = `
slug: paper
name: Paper
runtime:
  image: registry.example/paper@sha256:abc
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "paper.jar"]
  workingDir: /data
volumes:
  - name: world
    target: /data
variables:
${Arr.join(
  Arr.map(KEYS, (key) => `  ${key}: {}`),
  "\n",
)}
install:
  - name: Configure
    shell: { script: "true" }
`;

const set = (key: string, value: string, kind: "value" | "secret" = "value") =>
  ({ op: "set", key, kind, value }) as const;

/** Each container made so far: its environment, and the spec hash it is labelled with. */
const createdBodies = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(control.created, (bodies) =>
    Arr.map(bodies, ({ resolved }) => ({
      env: [...envLines(resolved.process)].sort(),
      secrets: Arr.map(resolved.secrets, Redacted.value).toSorted(),
      spec: resolved.labels[Label.spec],
    })),
  ),
);

const start = (unitId: Ids.UnitId) => TestLifecycle.startNow(unitId);

/** `KEY=value` lines of `env` for the recipe's keys, as the container gets them. */
const linesOf = (env: Readonly<Record<string, EnvValue>>) =>
  Arr.map(
    Arr.filter(KEYS, (key) => env[key] !== undefined),
    (key) => {
      const value = env[key];
      return `${key}=${typeof value === "string" || value === undefined ? (value ?? "") : Redacted.value(value.secret)}`;
    },
  );

/**
 * `paper` in project `shop`, its world mounted at `/data` and a spec desired; the project holds
 * a value, a secret and a value the server overrides, and the server one of its own of each kind.
 */
const scene = Effect.fn("scene")(function* (world: TestLifecycle.World) {
  const project = yield* (yield* Projects).create(world.admin, world.org, { name: "shop" });
  const unit = yield* (yield* Units).create(world.admin, project.id, {
    name: "paper",
    kind: "game",
    limits: LIMITS,
  });
  const volume = yield* (yield* Volumes.Volumes).create(world.admin, project.id, {
    name: "world",
    capBytes: 64 * 1024 * 1024,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  yield* TestLifecycle.mount(unit.id, volume.id, "/data");
  yield* TestLifecycle.desire(unit.id);
  const variables = yield* Variables;
  const onProject = (edits: Parameters<typeof variables.edit>[2]) =>
    variables.edit(world.admin, { kind: "project", id: project.id }, edits);
  const onServer = (edits: Parameters<typeof variables.edit>[2]) =>
    variables.edit(world.admin, { kind: "unit", id: unit.id }, edits);
  yield* onProject([
    set("MODE", "project-mode"),
    set("TOKEN", "project-token", "secret"),
    set("LEVEL", "project-level"),
    set("SHARED", "from-the-project"),
    set("GONE", "removed-later"),
  ]);
  yield* onServer([
    set("MODE", "server-mode"),
    set("TOKEN", "server-token"),
    set("LEVEL", "server-level", "secret"),
    set("PASSWORD", "hunter2", "secret"),
    set("OLD", "removed-later"),
  ]);
  yield* onProject([{ op: "remove", key: "GONE" }]);
  yield* onServer([{ op: "remove", key: "OLD" }]);
  return { unit: unit.id, onServer };
});

/** What the scene's server runs with, by key: its own over its project's, the removed gone. */
const EXPECTED = [
  "LEVEL=server-level",
  "MODE=server-mode",
  "PASSWORD=hunter2",
  "SHARED=from-the-project",
  "TOKEN=server-token",
];

layer(TestStore.platform, { buildPerTest: true })("catalog/Environment", (it) => {
  it.effect("reads a server's variables over its project's, a removed one gone", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { unit } = yield* scene(world);
        const environment = yield* (yield* ReadDb).read(Environment.read(unit));
        const kinds = Arr.map(
          Environment.effective(environment),
          ({ key, value }) => `${key}:${value.kind}`,
        );
        assert.deepStrictEqual(kinds, [
          "LEVEL:secret",
          "MODE:value",
          "PASSWORD:secret",
          "SHARED:value",
          "TOKEN:value",
        ]);
        assert.deepStrictEqual(
          Arr.map(environment.project, ({ key }) => key),
          ["LEVEL", "MODE", "SHARED", "TOKEN"],
          "the project's stay apart for templates, overridden ones included",
        );

        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          Effect.as(
            WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${unit}`),
            { result: undefined },
          ),
        );
        const gone = yield* (yield* ReadDb).read(Environment.read(unit));
        assert.deepStrictEqual(gone, { own: [], project: [] }, "a deleted server reads nothing");
      }),
    ),
  );

  it.effect("gives a start, a recipe step and a template the same environment", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { unit } = yield* scene(world);
        const file = yield* (yield* ManagedFiles).create(world.admin, unit, {
          target: "/config/app.env",
          content: Arr.join(
            Arr.map(KEYS, (key) => `${key}={{${key}}}\n`),
            "",
          ),
        });

        assert.strictEqual((yield* start(unit))._tag, "started");
        const [made] = yield* createdBodies;
        const started = Arr.filter(made?.env ?? [], (line) =>
          Arr.some(KEYS, (key) => Str.startsWith(`${key}=`)(line)),
        );
        assert.deepStrictEqual(started, EXPECTED, "the container's environment");
        assert.isFalse(
          Arr.some(made?.env ?? [], (line) => /^(GONE|OLD)=/u.test(line)),
          "a removed variable reaches nothing",
        );
        assert.deepStrictEqual(made?.secrets, ["hunter2", "server-level"], "masked in its output");

        const host = yield* FakeHostControl;
        const rendered = yield* host.entry(`${TestLifecycle.MANAGED}/${unit}/${file.id}`);
        const text = new TextDecoder().decode(
          rendered?.type === "file" ? rendered.content : undefined,
        );
        assert.deepStrictEqual(Arr.filter(text.split("\n"), Str.isNonEmpty), EXPECTED);
        assert.deepInclude(rendered, { mode: FileMode.fromStat(0o400) }, "it holds a secret");

        const recipe = yield* (yield* Recipes).create(world.admin, {
          slug: "paper",
          name: "Paper",
          yaml: RECIPE,
        });
        const steps = yield* Effect.provide(
          Effect.service(RecipeSteps.RecipeSteps),
          RecipeSteps.layer,
        );
        const step = steps.steps[RecipeSteps.RECIPE_STEPS.step];
        assert.isDefined(step);
        yield* TestLifecycle.stopNow(world.admin, unit);
        const operationId = yield* TestLifecycle.stuckOperation(world.admin, unit);
        const commits = yield* CommitCoordinator;
        const requests: Array<StepDefinitions.StepWorkerRequest> = [];
        let state: unknown;
        yield* step.run(
          {
            operationId,
            stepIdx: 0,
            attempt: 1,
            holdUnit: () => Effect.die("unexpected unit hold"),
            recordWriterStates: () => Effect.void,
            createWorker: () => Effect.succeed(ContainerId.make("worker")),
            discardWorker: Effect.die("unexpected worker"),
            note: () => Effect.die("unexpected note"),
            commitStepData: <A, E>(body: StepDefinitions.StepBody<A, never, E>) =>
              commits.commit<A, E | SqlError.SqlError>(body),
            runWorker: (request) =>
              Effect.sync(() => {
                requests.push(request);
                return {
                  containerId: ContainerId.make("worker"),
                  exitCode: 0,
                  logs: Masking.ownText(""),
                };
              }),
          },
          {
            input: {
              unitId: unit,
              recipeRevisionId: recipe.latestRevision.id,
              phase: "install",
              index: 0,
              workerImage: "alloco/alloco:1",
            },
            read: Effect.sync(() => Option.fromUndefinedOr(state)),
            commit: <A, E>(body: StepDefinitions.StepBody<A, unknown, E>) =>
              commits.commit<A, E | SqlError.SqlError>(
                Effect.map(body, (committed) => {
                  state = committed.checkpoint;
                  return { result: committed.result };
                }),
              ),
          },
        );
        const [request] = requests;
        assert.deepStrictEqual(linesOf(request?.env ?? {}), EXPECTED, "the recipe step's worker");
        assert.includeMembers(Arr.map(Policy.secretsOf(request ?? {}), Redacted.value), [
          "hunter2",
          "server-level",
        ]);
      }),
    ),
  );

  it.effect("makes a new container once a secret rotates, its spec naming only the version", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { unit, onServer } = yield* scene(world);
        assert.strictEqual((yield* start(unit))._tag, "started");
        yield* TestLifecycle.stopNow(world.admin, unit);
        assert.strictEqual((yield* start(unit))._tag, "started");
        assert.strictEqual((yield* createdBodies).length, 1, "the same spec keeps its container");

        yield* TestLifecycle.stopNow(world.admin, unit);
        yield* onServer([set("PASSWORD", "rotated-password", "secret")]);
        assert.strictEqual((yield* start(unit))._tag, "started");
        const [first, second] = yield* createdBodies;
        assert.include(second?.env ?? [], "PASSWORD=rotated-password");
        assert.notStrictEqual(second?.spec, first?.spec);
        assert.notInclude(String(second?.spec), "rotated-password");
      }),
    ),
  );

  it.effect(
    "counts the environment a start gives: fixed values in, the variables they hide out",
    () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const project = yield* (yield* Projects).create(world.admin, world.org, { name: "shop" });
          const unit = yield* (yield* Units).create(world.admin, project.id, {
            name: "paper",
            kind: "game",
            limits: LIMITS,
          });
          const volume = yield* (yield* Volumes.Volumes).create(world.admin, project.id, {
            name: "world",
            capBytes: 64 * 1024 * 1024,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          yield* TestLifecycle.mount(unit.id, volume.id, "/data");
          // Sixteen of the longest values fill the limit exactly.
          const full = Arr.makeBy(16, (index) => set(`V${index}`, "v".repeat(65_536)));
          yield* (yield* Variables).edit(world.admin, { kind: "unit", id: unit.id }, full);
          const fixing = (env: Readonly<Record<string, string>>) =>
            TestLifecycle.desireSpec(unit.id, { ...TestLifecycle.SPEC, env });

          yield* fixing({ HOME: "/data" });
          const refused = yield* Effect.flip(start(unit.id));
          assert.include(refused.message, "The variables do not fit");

          // A fixed V0 hides the server's, whose 64 KiB then count for nothing.
          yield* fixing({ HOME: "/data", V0: "fixed" });
          yield* start(unit.id);
          const [made] = yield* createdBodies;
          assert.include(made?.env ?? [], "V0=fixed");
        }),
      ),
  );
});
