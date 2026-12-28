import { Access, type Builds as Wire, FileMode, Ids, System } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { envLines, type Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import {
  EngineConflict,
  EngineError,
  EngineNotFound,
  EngineOffline,
} from "@alloco/runtime/engine/EngineErrors.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl, revealed } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Statement } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { expectTypeOf } from "vitest";

import { Authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/OrganisationService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BuildDisks from "./BuildDisks.ts";
import { BUILDER_USER, BuildKit, imageTag } from "./BuildKit.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import { Builds } from "./BuildService.ts";
import * as BuildSettings from "./BuildSettings.ts";
import * as FakeBuildKit from "./FakeBuildKit.ts";
import {
  built,
  type Decorate,
  REGISTRY,
  REGISTRY_PASSWORD,
  REPOSITORY,
  type Rewire,
  type Script,
  settled,
  VOLUMES,
  world,
} from "./TestBuilds.ts";

/** An integration row of `org`, as the catalog stores one, its token sealed when it has one. */
const integration = Effect.fn("integration")(function* (
  org: Ids.OrgId,
  kind: "git" | "cloudflare",
  address: string,
  token?: string,
) {
  const id = yield* Ids.make("int");
  const commits = yield* CommitCoordinator;
  const secrets = yield* Secrets;
  yield* commits.commit(
    Effect.gen(function* () {
      const sql = yield* WriteSql;
      const sealed =
        token === undefined
          ? null
          : yield* secrets.createVersion({
              scope: `org:${org}`,
              keyName: "token",
              plaintext: Redacted.make(token),
            });
      yield* sql`
        INSERT INTO integration
          (id, organisation_id, name, kind, address, credential_secret_version_id, created_at,
            updated_at)
        VALUES (${id}, ${org}, ${id}, ${kind}, ${address}, ${sealed}, 0, 0)
      `;
      return { result: undefined };
    }),
  );
  return id;
});

const source = { repository: REPOSITORY, ref: "main" };
const GiB = 1024 ** 3;

/** Starts a build and waits for its operation to settle: the build as it ended. */
const buildOnce = Effect.fn("buildOnce")(function* (
  principal: Principal,
  project: Ids.ProjectId,
  from: Wire.BuildCreate = source,
) {
  const builds = yield* Builds;
  const { operationId: operation, buildId: id } = yield* builds.create(principal, project, from);
  const ended = yield* settled(operation);
  return { id, operation: ended, build: (yield* builds.get(principal, id)).value };
});

const SCRATCH = `${VOLUMES}/.builds/scratch`;
const cacheOf = (project: Ids.ProjectId) => `${VOLUMES}/.builds/cache/${project}`;

/** What a build leaves behind: locks, builder containers, scratch directories and their quota ids. */
const leftovers = Effect.gen(function* () {
  const engine = yield* Engine;
  const host = yield* Host;
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
  const containers = yield* BuildObjects.containersOf(engine);
  const listed = yield* host.listDir(SCRATCH, "", { limit: 100 });
  const ids =
    yield* TestAccess.select`SELECT owner_id FROM build_quota WHERE owner_id GLOB 'bld_*'`;
  return {
    locks: locks.length,
    containers: containers.length,
    scratches: listed._tag === "listed" ? listed.entries.length : 0,
    scratchIds: ids.length,
  };
});

const CLEAN = { locks: 0, containers: 0, scratches: 0, scratchIds: 0 };

/** One pass of the sweep the engine watcher runs. */
const sweep = Effect.gen(function* () {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const disks = yield* BuildDisks.BuildDisks;
  yield* BuildObjects.sweep(engine, readDb, disks);
});

const markLostOn = Effect.fn("markLostOn")(function* (engine: EngineShape) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  yield* BuildObjects.markLostImages(engine, readDb, commits);
});

/** The quota project id `owner`'s build directory holds, if any. */
const quotaIdOf = Effect.fn("quotaIdOf")(function* (owner: string) {
  const [row] =
    yield* TestAccess.select`SELECT quota_project_id FROM build_quota WHERE owner_id = ${owner}`;
  return row === undefined ? undefined : Number(row[0]);
});

const isBuild = FakeBuildKit.isBuildKit;
const isFetch = (body: Resolved) =>
  Option.isSome(FakeBuildKit.buildOf(body)) && !FakeBuildKit.isBuildKit(body);

const exits =
  (pick: (body: Resolved) => boolean, exitCode: number, logs: string): Script =>
  (body) =>
    Effect.succeed(pick(body) ? Option.some({ exitCode, logs }) : Option.none());

/** Builds that, while `during` holds an effect, run it and then fail with `logs`; others succeed. */
const failsAfter =
  (during: { current: Option.Option<Effect.Effect<void>> }, logs: string): Script =>
  (body) =>
    isBuild(body) && Option.isSome(during.current)
      ? Effect.as(during.current.value, Option.some({ exitCode: 1, logs }))
      : Effect.succeedNone;

/** A build that, once started, says so and runs until something stops it. */
const hanging =
  (started: Deferred.Deferred<void>): Script =>
  (body) =>
    isBuild(body)
      ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
      : Effect.succeedNone;

const createdBodies = Effect.flatMap(FakeEngineControl, (control) => control.created);

const offline = (operation: string) => EngineOffline.make({ operation, cause: "fixture" });
const isBuiltTag = (ref: string) => ref.startsWith("alloco.local/build:");

/** The engine loads the first build image and stops answering before it says so. */
const dropsFirstLoad: Decorate = (engine) =>
  Effect.map(Ref.make(true), (armed) => ({
    ...engine,
    loadImage: (ref, archive) =>
      Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
        first
          ? Effect.andThen(engine.loadImage(ref, archive), Effect.fail(offline("load image")))
          : engine.loadImage(ref, archive),
      ),
  }));

/** The engine drops the build cleanup's first listing of its containers, after the image loaded. */
const dropsCleanup: Decorate = (engine) =>
  Effect.map(Ref.make<"waiting" | "loaded" | "dropped">("waiting"), (phase) => ({
    ...engine,
    loadImage: (ref, archive) =>
      Effect.tap(engine.loadImage(ref, archive), () =>
        Ref.update(phase, (now) => (now === "waiting" ? "loaded" : now)),
      ),
    listContainers: (labels) =>
      Effect.flatMap(Ref.get(phase), (now) =>
        now === "loaded" && labels?.[Label.operation] !== undefined
          ? Effect.andThen(Ref.set(phase, "dropped"), Effect.fail(offline("list containers")))
          : engine.listContainers(labels),
      ),
  }));

/** The engine takes a build's whole image and never answers. */
const stallsLoad =
  (entered: Deferred.Deferred<void>): Decorate =>
  (engine) =>
    Effect.succeed({
      ...engine,
      loadImage: (_ref, archive) =>
        Stream.runDrain(archive).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never),
        ),
    });

/** The engine fails the first removal of a build image. */
const dropsFirstRemoval: Decorate = (engine) =>
  Effect.map(Ref.make(true), (armed) => ({
    ...engine,
    removeImage: (ref) =>
      Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
        first && isBuiltTag(ref) ? Effect.fail(offline("remove image")) : engine.removeImage(ref),
      ),
  }));

/**
 * The engine reads the first build's whole image but does not answer. It tags the image once
 * `finish` opens, after alloco has stopped waiting for the import.
 */
const tagsLate =
  (entered: Deferred.Deferred<void>, finish: Deferred.Deferred<void>): Decorate =>
  (engine) =>
    Effect.map(Ref.make(true), (armed) => ({
      ...engine,
      loadImage: (ref, archive) =>
        Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
          first
            ? Effect.gen(function* () {
                const bytes = yield* Stream.runCollect(archive);
                yield* Deferred.await(finish).pipe(
                  Effect.andThen(engine.loadImage(ref, Stream.fromIterable(bytes))),
                  Effect.ignore,
                  Effect.forkDetach,
                );
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              })
            : engine.loadImage(ref, archive),
        ),
    }));

/** The engine takes one part of the first build's image, then refuses it. */
const failsFirstLoad: Decorate = (engine) =>
  Effect.map(Ref.make(true), (armed) => ({
    ...engine,
    loadImage: (ref, archive) =>
      Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
        first
          ? Effect.andThen(
              Stream.runHead(archive),
              Effect.fail(EngineError.make({ operation: "load image", detail: "fixture" })),
            )
          : engine.loadImage(ref, archive),
      ),
  }));

const countsLoads =
  (loads: Ref.Ref<number>): Decorate =>
  (engine) =>
    Effect.succeed({
      ...engine,
      loadImage: (ref, archive) =>
        Effect.andThen(
          Ref.update(loads, (n) => n + 1),
          engine.loadImage(ref, archive),
        ),
    });

const JournaledImage = Schema.Struct({ image: Schema.Unknown });
const decodeJournaled = Schema.decodeUnknownOption(JournaledImage);

/**
 * Alloco stops after a checkpoint or after settlement, before the step ends. It starts again
 * once `meanwhile` ran, and the step's handler runs again on what it journaled.
 */
const restartsOnce =
  (
    due: "expected" | "arriving" | "settled",
    meanwhile: Effect.Effect<void> = Effect.void,
  ): Rewire =>
  (steps) => {
    const build = steps["build.buildkit"];
    if (build === undefined) return steps;
    return {
      ...steps,
      "build.buildkit": {
        ...build,
        run: (context, journaled) =>
          build
            .run(context, {
              ...journaled,
              commit: (body) =>
                Effect.flatMap(
                  journaled.commit(
                    Effect.map(body, (committed) => ({
                      ...committed,
                      result: {
                        value: committed.result,
                        stops: Option.exists(
                          decodeJournaled(committed.checkpoint),
                          ({ image }) => image === due,
                        ),
                      },
                    })),
                  ),
                  ({ value, stops }) =>
                    stops ? Effect.die("alloco stopped") : Effect.succeed(value),
                ),
            })
            .pipe(
              Effect.andThen(due === "settled" ? Effect.die("alloco stopped") : Effect.void),
              Effect.catchDefect(() => Effect.andThen(meanwhile, build.run(context, journaled))),
            ),
      },
    };
  };

/** Alloco shuts down once, after the clear took its lock and removed what `first` removes. */
const stopsClearing =
  (first: { current: Effect.Effect<void> }): Rewire =>
  (steps) => {
    const clear = steps["build.clearCache"];
    if (clear === undefined) return steps;
    let armed = true;
    return {
      ...steps,
      "build.clearCache": {
        ...clear,
        run: (context, journaled) =>
          clear.run(
            {
              ...context,
              commitStepData: (body) =>
                Effect.tap(context.commitStepData(body), () => {
                  if (!armed) return Effect.void;
                  armed = false;
                  return Effect.andThen(first.current, Effect.interrupt);
                }),
            },
            journaled,
          ),
      },
    };
  };

/** The step a failure that ended its operation stopped at. */
const failedStep = (operation: {
  readonly steps: ReadonlyArray<{ readonly state: string; readonly tag: string }>;
}) =>
  Arr.findFirst(operation.steps, (step) => step.state === "failed").pipe(
    Option.map((step) => step.tag),
    Option.getOrNull,
  );

const buildOf = Effect.fn("buildOf")(function* (operation: Ids.OperationId) {
  const [row] = yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operation}`;
  return Ids.BuildId.make(String(row?.[0]));
});

/** An engine whose logs of a build's fetch step fail with `detail`. */
const fetchLogsFail =
  (failure: (id: string) => EngineConflict | EngineNotFound): Decorate =>
  (engine) =>
    Effect.succeed({
      ...engine,
      logs: (id, options) =>
        Stream.unwrap(
          engine
            .inspectContainer(id)
            .pipe(
              Effect.map((inspected) =>
                inspected.labels[Label.step] === "1"
                  ? Stream.fail(failure(id))
                  : engine.logs(id, options),
              ),
            ),
        ),
    });

layer(TestStore.platform, { buildPerTest: true })("builds/Builds", (it) => {
  it.effect("keeps following a finished build until every retained page has been read", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "logs");
          const finished = yield* buildOnce(admin, project);
          assert.strictEqual(finished.build.state, "succeeded");
          const builds = yield* Builds;
          const first = yield* builds.log(admin, finished.id, undefined);
          assert.strictEqual(first.entries.length, 1000);
          assert.isFalse(first.done);
          const second = yield* builds.log(admin, finished.id, first.next);
          assert.strictEqual(second.entries.length, 1000);
          assert.isFalse(second.done);
          const last = yield* builds.log(admin, finished.id, second.next);
          assert.isTrue(last.done);
          const lines = [...first.entries, ...second.entries, ...last.entries];
          assert.strictEqual(
            lines.filter((line) => line.text.startsWith("build line ")).length,
            2005,
          );
        }),
      (body) =>
        Effect.succeed(
          isBuild(body)
            ? Option.map(FakeBuildKit.succeeded(body), (ran) => ({
                ...ran,
                logs: `${Arr.range(1, 2005)
                  .map((n) => `build line ${n}`)
                  .join("\n")}\n${ran.logs}`,
              }))
            : Option.none(),
        ),
    ),
  );
  it.effect("starts a log over from its first line for a caller counting in another epoch", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "logs");
        const finished = yield* buildOnce(admin, project);
        const first = yield* builds.log(admin, finished.id, undefined);
        assert.isFalse(first.reset);
        assert.match(first.epoch, /^live-/u);
        assert.isAbove(first.entries.length, 1);
        const same = yield* builds.log(admin, finished.id, 1, first.epoch);
        assert.deepInclude(same, { reset: false, epoch: first.epoch });
        assert.strictEqual(same.entries[0]?.seq, 2);
        // What a client still holding a cursor from before alloco restarted sends.
        const stale = yield* builds.log(admin, finished.id, 1, "live-before-restart");
        assert.deepInclude(stale, { reset: true, epoch: first.epoch, done: true });
        assert.strictEqual(stale.entries[0]?.seq, 1);
      }),
    ),
  );

  it.effect("reads a page of builds off its index, never the whole project", () =>
    world(({ org }) =>
      Effect.gen(function* () {
        const project = yield* TestAccess.project(org, "web");
        const ids = yield* Effect.forEach(
          Arr.range(0, 299),
          (index) => built(project, undefined, Math.floor(index / 3)),
          { concurrency: 1 },
        );
        const readDb = yield* ReadDb;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const read = (page: BuildRows.Page) =>
          readDb.read(BuildRows.selectRows({ project, page })).pipe(
            Effect.provideService(Statement.CurrentTransformer, (self) =>
              Effect.sync(() => {
                statements.push(self.compile());
                return self;
              }),
            ),
          );
        // The three builds of millisecond 50 are ordered by ID alone: the smallest is the last.
        const lastOf50 = ids.slice(150, 153).toSorted()[0];
        const first = yield* read({ limit: 8 });
        const older = yield* read({ before: lastOf50, limit: 8 });
        const usable = yield* read({ limit: 8, deployable: true });
        assert.deepStrictEqual(
          [first.length, older.length, older[0]?.created_at.epochMilliseconds, usable.length],
          [8, 8, 49, 0],
        );
        for (const [query, params] of statements) {
          const plan = yield* WriteDb.use(({ sql }) =>
            sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
          );
          const lines = Arr.map(plan, (row) => row.detail);
          // Deployable builds are read off their own index: no walk past failed ones.
          const index = query.includes("image_removed_at IS NULL")
            ? "build_deployable"
            : "build_project";
          assert.isTrue(
            Arr.some(lines, (line) => line.startsWith(`SEARCH b USING INDEX ${index} `)),
            lines.join("\n"),
          );
          assert.isFalse(
            Arr.some(lines, (line) => line.includes("TEMP B-TREE") || line.startsWith("SCAN b")),
            lines.join("\n"),
          );
        }
      }),
    ),
  );

  it.effect("lists a project's builds newest first, each in the state its outcome gives", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "web");
        const running = yield* built(project);
        const done = yield* built(project, "succeeded", 1);
        const listed = yield* builds.list(admin, project, { limit: 50 });
        assert.deepStrictEqual(
          Arr.map(listed.value.builds, (build) => [build.id, build.state, build.imageAvailable]),
          [
            [done, "succeeded", true],
            [running, "running", false],
          ],
        );
        const one = yield* builds.get(admin, running);
        assert.deepInclude(one.value, {
          repository: REPOSITORY,
          context: ".",
          dockerfile: "Dockerfile",
          finishedAt: null,
        });
        const log = yield* builds.log(admin, done, 7);
        assert.deepStrictEqual(log, {
          entries: [],
          next: 7,
          done: true,
          epoch: "journal",
          reset: false,
        });
      }),
    ),
  );

  it.effect("checks a build's source canonically, storing the URL the fetch reaches", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const organisations = yield* Organisations;
        const project = yield* TestAccess.project(org, "web");
        const git = yield* integration(org, "git", "https://github.com/acme");
        const dns = yield* integration(org, "cloudflare", "example.com");
        const other = yield* organisations.create(admin, {
          name: "beta",
          budget: TestAccess.BUDGET,
        });
        const foreign = yield* integration(other.id, "git", "https://github.com/acme");
        const create = (repository: string, integrationId?: Ids.IntegrationId) =>
          TestAccess.refusal(
            builds.create(admin, project, {
              repository,
              ref: "main",
              ...(integrationId === undefined ? {} : { integrationId }),
            }),
          );
        const refused = yield* Effect.all(
          [
            create("https://github.com/acme-evil/app", git),
            create("https://github.com/acme/../other/app", git),
            create("https://github.com/acme/%2E%2e/other/app", git),
            create("https://github.com/acme/app%2F..%2F..%2Fother", git),
            create("https://github.com:8443/acme/app", git),
            create("https://10.0.0.1/acme/app"),
            create(REPOSITORY, dns),
            create(REPOSITORY, foreign),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(Arr.dedupe(refused), ["Invalid"]);
        const spelled = yield* buildOnce(admin, project, {
          repository: "https://GitHub.com:443/acme/app/",
          ref: "main",
          integrationId: git,
        });
        assert.strictEqual(spelled.build.repository, REPOSITORY);
        assert.strictEqual(spelled.build.state, "succeeded");
        const none = yield* TestAccess.select`SELECT count(*) FROM build`;
        assert.deepStrictEqual(none, [[1]]);
      }),
    ),
  );

  it.effect("fetches, builds, loads the image under the build's own tag, and leaves nothing", () =>
    world(({ admin, org, published }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const engine = yield* Engine;
        const project = yield* TestAccess.project(org, "web");
        const before = yield* published;
        const { id, operation, build } = yield* buildOnce(admin, project, {
          ...source,
          ref: "v1.2",
        });
        assert.strictEqual(operation.state, "done");
        assert.deepInclude(build, {
          state: "succeeded",
          commit: FakeBuildKit.fakeCommit(id),
          imageAvailable: true,
          error: null,
        });
        const image = yield* engine.inspectImage(imageTag(id));
        assert.strictEqual(build.imageId, image.id);
        assert.strictEqual(build.imageBytes, FakeBuildKit.fakeImage(id).bytes.length);
        const remaining = yield* leftovers;
        assert.deepStrictEqual(remaining, CLEAN);

        const bodies = yield* createdBodies;
        const fetch = Arr.findFirst(bodies, ({ resolved }) => isFetch(resolved));
        const buildKit = Arr.findFirst(bodies, ({ resolved }) => isBuild(resolved));
        assert.isTrue(Option.isSome(fetch) && Option.isSome(buildKit));
        if (Option.isNone(fetch) || Option.isNone(buildKit)) return;
        assert.includeMembers(
          [...envLines(fetch.value.resolved.process)],
          [`ALLOCO_REF=v1.2`, `ALLOCO_CONTEXT=.`, `ALLOCO_REPOSITORY=${REPOSITORY}`],
        );
        assert.include(envLines(buildKit.value.resolved.process), "ALLOCO_CONTEXT=.");
        assert.isFalse(
          Arr.some(envLines(fetch.value.resolved.process), Str.startsWith("GIT_TOKEN=")),
        );
        assert.deepInclude(fetch.value.resolved.network, {
          mode: "bridge",
          network: "alloco.test.builds",
        });
        assert.deepStrictEqual(buildKit.value.resolved.user, { uid: 1000, gid: 1000 });
        assert.deepStrictEqual(buildKit.value.resolved.capabilities, ["SETUID", "SETGID"]);
        assert.strictEqual(buildKit.value.resolved.seccomp, "unconfined");
        assert.deepStrictEqual(fetch.value.resolved.capabilities, []);
        assert.isTrue(fetch.value.resolved.noNewPrivileges);
        assert.strictEqual(
          buildKit.value.resolved.limits.memoryBytes,
          System.DEFAULT_BUILD_SETTINGS.memoryBytes,
        );
        assert.strictEqual(
          buildKit.value.resolved.limits.pids,
          4096,
          "room for JVM, cargo and pnpm threads",
        );

        const log = yield* builds.log(admin, id, undefined);
        const lines = Arr.map(log.entries, (entry) => entry.text);
        assert.includeMembers(lines, ["fetching the source", "#2 exporting to oci image format"]);
        assert.isTrue(log.done);
        const after = yield* builds.log(admin, id, log.next);
        assert.deepStrictEqual(after.entries, []);
        const allEvents = yield* published;
        const events = TestAccess.since(before, allEvents);
        assert.include(events, `resource.changed:${id}`);
      }),
    ),
  );

  it.effect("ends a build that fails or misses its ref as failed, and frees the node", () =>
    Effect.forEach(
      [
        {
          script: exits(isFetch, 128, "fatal: couldn't find remote ref nope\n"),
          error: "could not be fetched",
          detail: "couldn't find remote ref nope",
        },
        {
          script: exits(isBuild, 1, 'ERROR: process "/bin/sh -c make" did not complete\n'),
          error: "The build failed.",
          detail: "did not complete",
        },
        {
          script: exits(isBuild, 0, "BuildKit said nothing\n"),
          error: "The build failed.",
          detail: "reported no image",
        },
      ],
      ({ script, error, detail }) =>
        world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const project = yield* TestAccess.project(org, "web");
              const { operation, build } = yield* buildOnce(admin, project);
              assert.strictEqual(operation.state, "failed");
              assert.strictEqual(build.state, "failed");
              assert.include(build.error ?? "", error);
              assert.include(build.error ?? "", detail);
              assert.isFalse(build.imageAvailable);
              const remaining = yield* leftovers;
              assert.deepStrictEqual(remaining, CLEAN);
            }),
          script,
        ),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect(
    "ends a build past its time limit as failed, its builder stopped and the lock released",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        yield* world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const builds = yield* Builds;
              const project = yield* TestAccess.project(org, "web");
              const { operationId: operation } = yield* builds.create(admin, project, source);
              yield* Deferred.await(started);
              // Killed, the builder never trims what it cached: more than a trimmed cache counts.
              const host = yield* FakeHostControl;
              const untrimmed = (System.DEFAULT_BUILD_SETTINGS.diskBytes * 3) / 4;
              yield* host.setUsage(cacheOf(project), { bytesUsed: untrimmed, inodesUsed: 99 });
              yield* TestClock.adjust("31 minutes");
              const ended = yield* settled(operation);
              assert.strictEqual(ended.state, "failed");
              const listed = yield* builds.list(admin, project, { limit: 50 });
              assert.deepInclude(listed.value.builds[0], { state: "failed" });
              assert.include(listed.value.builds[0]?.error ?? "", "ran past its 30-minute limit");
              const cache = yield* host.entry(cacheOf(project));
              assert.isUndefined(cache, "the untrimmed cache went");
              const remaining = yield* leftovers;
              assert.deepStrictEqual(remaining, CLEAN);
            }),
          hanging(started),
          undefined,
          "1 minute",
        );
      }),
  );

  it.effect("reports a build the kernel held at its disk cap and starts its project cold", () => {
    const during = { current: Option.none<Effect.Effect<void>>() };
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const warm = yield* buildOnce(admin, project);
          assert.strictEqual(warm.build.state, "succeeded");
          const cacheId = yield* quotaIdOf(project);
          assert.isAtLeast(cacheId ?? 0, BuildDisks.FIRST_QUOTA_PROJECT);
          const cap = System.DEFAULT_BUILD_SETTINGS.diskBytes;
          const quota = yield* host.quotaOf(cacheOf(project));
          assert.deepStrictEqual([quota?.projectId, quota?.bytesCap], [cacheId, cap]);
          // ENOSPC stops the write within an allocation of the cap.
          during.current = Option.some(
            host.setUsage(cacheOf(project), { bytesUsed: cap - 1024 * 1024, inodesUsed: 9 }),
          );
          const full = yield* buildOnce(admin, project);
          assert.strictEqual(full.build.state, "failed");
          assert.include(full.build.error ?? "", "The build ran out of its 20 GiB disk.");
          const entry = yield* host.entry(cacheOf(project));
          assert.isUndefined(entry, "the next build starts cold");
          const kept = yield* quotaIdOf(project);
          assert.strictEqual(kept, cacheId, "the project keeps its id");
          const left = yield* leftovers;
          assert.deepStrictEqual(left, CLEAN);
        }),
      failsAfter(during, "#6 ERROR: process did not complete successfully: exit code: 1\n"),
    );
  });

  it.effect("tells a build out of files from one out of bytes", () => {
    const during = { current: Option.none<Effect.Effect<void>>() };
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const files = inodeCapOf(System.DEFAULT_BUILD_SETTINGS.diskBytes);
          during.current = Option.some(
            host.setUsage(cacheOf(project), { bytesUsed: 1024 * 1024, inodesUsed: files }),
          );
          const full = yield* buildOnce(admin, project);
          assert.strictEqual(full.build.state, "failed");
          assert.include(
            full.build.error ?? "",
            `The build ran out of files: its 20 GiB disk holds at most ${files}.`,
          );
        }),
      failsAfter(during, "#6 ERROR: process did not complete successfully: exit code: 1\n"),
    );
  });

  it.effect("keeps a project's cache warm when its build's own scratch ran full", () => {
    const during = { current: Option.none<Effect.Effect<void>>() };
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const readDb = yield* ReadDb;
          const cap = System.DEFAULT_BUILD_SETTINGS.diskBytes;
          // The export to the scratch hits its cap; the cache holds no more than it keeps.
          during.current = Option.some(
            Effect.flatMap(TestAccess.select`SELECT id FROM build WHERE outcome IS NULL`, ([row]) =>
              host.setUsage(`${SCRATCH}/${String(row?.[0])}`, {
                bytesUsed: cap,
                inodesUsed: 9,
              }),
            ).pipe(Effect.orDie, Effect.provideService(ReadDb, readDb)),
          );
          const full = yield* buildOnce(admin, project);
          assert.strictEqual(full.build.state, "failed");
          assert.include(full.build.error ?? "", "The build ran out of its 20 GiB disk.");
          const entry = yield* host.entry(cacheOf(project));
          assert.isDefined(entry, "the cache stays warm");
          const left = yield* leftovers;
          assert.deepStrictEqual(left, CLEAN);
        }),
      failsAfter(during, "#9 ERROR: failed to export: write /work/buildkit/x\n"),
    );
  });

  it.effect("says a checkout ran out of disk when the kernel held its scratch at the cap", () =>
    Effect.gen(function* () {
      const fills: { current: Effect.Effect<void> } = { current: Effect.void };
      const fetchFills: Script = (body) =>
        isFetch(body)
          ? Effect.as(fills.current, Option.some({ exitCode: 128, logs: "fatal: write error\n" }))
          : Effect.succeedNone;
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const host = yield* FakeHostControl;
            const readDb = yield* ReadDb;
            const project = yield* TestAccess.project(org, "web");
            fills.current = Effect.flatMap(
              TestAccess.select`SELECT id FROM build WHERE outcome IS NULL`,
              ([row]) =>
                host.setUsage(`${SCRATCH}/${String(row?.[0])}`, {
                  bytesUsed: System.DEFAULT_BUILD_SETTINGS.diskBytes,
                  inodesUsed: 9,
                }),
            ).pipe(Effect.orDie, Effect.provideService(ReadDb, readDb));
            const ended = yield* buildOnce(admin, project);
            assert.strictEqual(ended.build.state, "failed");
            assert.include(ended.build.error ?? "", "The checkout ran out of its 20 GiB disk.");
          }),
        fetchFills,
      );
    }),
  );

  it.effect("says which secret arguments are too short to mask", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "short");
        const lines = Effect.fnUntraced(function* (args: NonNullable<Wire.BuildCreate["args"]>) {
          const { build } = yield* buildOnce(admin, project, { ...source, args });
          const log = yield* builds.log(admin, build.id, undefined);
          return Arr.filter(
            Arr.map(log.entries, (entry) => entry.text),
            Str.startsWith("Not masked"),
          );
        });
        const long = { value: "npm_s3cr3t-token", secret: true };
        const some = yield* lines({
          PIN: { value: "1234", secret: true },
          FLAG: { value: "true", secret: true },
          LEVEL: { value: "1" },
          LONG: long,
        });
        assert.deepStrictEqual(some, [
          "Not masked in this output, as too short or simple: FLAG, PIN",
        ]);
        const none = yield* lines({ LEVEL: { value: "1" }, LONG: long });
        assert.deepStrictEqual(none, []);
      }),
    ),
  );

  it.effect("builds with its arguments, seals and masks secret ones, and repeats them", () => {
    const secret = "npm_s3cr3t-token";
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "args");
          const first = yield* buildOnce(admin, project, {
            ...source,
            args: { VERSION: { value: "1.0" }, NPM_TOKEN: { value: secret, secret: true } },
          });
          assert.strictEqual(first.build.state, "succeeded");
          assert.deepStrictEqual(first.build.args, {
            NPM_TOKEN: { value: null, secret: true },
            VERSION: { value: "1.0", secret: false },
          });
          const stored = yield* TestAccess.select`
            SELECT name, value, secret_version_id IS NOT NULL FROM build_arg
            WHERE build_id = ${first.id} ORDER BY name
          `;
          assert.deepStrictEqual(stored, [
            ["NPM_TOKEN", null, 1],
            ["VERSION", "1.0", 0],
          ]);
          const log = yield* builds.log(admin, first.id, undefined);
          const lines = Arr.map(log.entries, (entry) => entry.text);
          assert.include(lines, "#5 0.1 token is [alloco_secret]");
          assert.isFalse(Arr.some(lines, Str.includes(secret)));
          const journal = yield* TestAccess.select`SELECT checkpoint_json FROM operation_step`;
          assert.isFalse(Arr.some(journal.flat(), (cell) => String(cell).includes(secret)));

          const bodies = yield* createdBodies;
          const builders = Arr.filter(bodies, ({ resolved }) => isBuild(resolved));
          const firstBuilder = builders[0]?.resolved;
          assert.include(
            firstBuilder === undefined ? [] : envLines(firstBuilder.process),
            `ALLOCO_SECRET_NPM_TOKEN=${secret}`,
          );
          assert.includeMembers(
            [...(firstBuilder?.process.cmd ?? [])],
            ["build-arg:VERSION=1.0", "id=NPM_TOKEN,env=ALLOCO_SECRET_NPM_TOKEN"],
          );
          assert.notInclude(firstBuilder?.process.cmd?.join(" ") ?? "", secret);

          const again = yield* buildOnce(admin, project, {
            ...source,
            argsFrom: first.id,
            args: { VERSION: null, EXTRA: { value: "x" } },
          });
          assert.deepStrictEqual(again.build.args, {
            EXTRA: { value: "x", secret: false },
            NPM_TOKEN: { value: null, secret: true },
          });
          const rebodies = yield* createdBodies;
          const rebuilt = Arr.filter(rebodies, ({ resolved }) => isBuild(resolved)).at(-1);
          assert.include(
            rebuilt === undefined ? [] : envLines(rebuilt.resolved.process),
            `ALLOCO_SECRET_NPM_TOKEN=${secret}`,
          );
          assert.notInclude(rebuilt?.resolved.process.cmd ?? [], "build-arg:VERSION=1.0");

          const elsewhere = yield* TestAccess.project(org, "elsewhere");
          const foreign = yield* Effect.flip(
            builds.create(admin, elsewhere, { ...source, argsFrom: first.id }),
          );
          assert.include(foreign, { _tag: "Invalid", code: "invalid_build_args" });
          const crowded = Object.fromEntries(
            Arr.makeBy(32, (index) => [`A${index}`, { value: "x" }]),
          );
          const tooMany = yield* Effect.flip(
            builds.create(admin, project, { ...source, argsFrom: first.id, args: crowded }),
          );
          assert.include(tooMany, { _tag: "Invalid", code: "invalid_build_args" });
        }),
      (body) =>
        Effect.succeed(
          isBuild(body)
            ? Option.map(FakeBuildKit.succeeded(body), (ran) => ({
                ...ran,
                logs: `#5 0.1 token is ${secret}\n${ran.logs}`,
              }))
            : Option.none(),
        ),
    );
  });

  it.effect("hands the builder every registry credential its organisation has, masked", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "private-base");
          const ended = yield* buildOnce(admin, project);
          assert.strictEqual(ended.build.state, "succeeded");
          const bodies = yield* createdBodies;
          const builder = Arr.filter(bodies, ({ resolved }) => isBuild(resolved))[0];
          const auth = btoa(`robot:${REGISTRY_PASSWORD}`);
          assert.include(
            builder === undefined ? [] : envLines(builder.resolved.process),
            `ALLOCO_DOCKER_AUTH={"auths":{"${REGISTRY}":{"auth":"${auth}"}}}`,
          );
          const log = yield* builds.log(admin, ended.id, undefined);
          assert.include(
            Arr.map(log.entries, (entry) => entry.text),
            "#2 auth [alloco_secret] for robot",
          );
        }),
      (body) =>
        Effect.succeed(
          isBuild(body)
            ? Option.map(FakeBuildKit.succeeded(body), (ran) => ({
                ...ran,
                logs: `#2 auth ${REGISTRY_PASSWORD} for robot\n${ran.logs}`,
              }))
            : Option.none(),
        ),
    ),
  );

  it.effect("builds a Dockerfile from a subdirectory of the checkout", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "web");
        const { operationId: operation, buildId: id } = yield* builds.create(admin, project, {
          ...source,
          context: "./apps//web/",
          dockerfile: "docker/Dockerfile",
        });
        assert.strictEqual((yield* settled(operation)).state, "done");
        const build = (yield* builds.get(admin, id)).value;
        assert.deepInclude(build, { state: "succeeded", dockerfile: "docker/Dockerfile" });
        const bodies = yield* createdBodies;
        const buildKit = Arr.findLast(bodies, ({ resolved }) => isBuild(resolved));
        assert.isTrue(Option.isSome(buildKit));
        if (Option.isNone(buildKit)) return;
        assert.includeMembers(
          [...envLines(buildKit.value.resolved.process)],
          ["ALLOCO_CONTEXT=apps/web", "ALLOCO_DOCKERFILE=docker/Dockerfile"],
        );
      }),
    ),
  );

  it.effect("starts a project's build cold once a lowered disk setting no longer holds it", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const commits = yield* CommitCoordinator;
        const project = yield* TestAccess.project(org, "web");
        const warm = yield* buildOnce(admin, project);
        assert.strictEqual(warm.build.state, "succeeded");
        // Kept between builds under the old setting: more than all of the new one.
        yield* host.setUsage(cacheOf(project), { bytesUsed: 4 * GiB, inodesUsed: 99 });
        yield* host.addFile(`${cacheOf(project)}/snapshots/kept`);
        yield* commits.commit(
          Effect.as(
            BuildSettings.write(
              { ...System.DEFAULT_BUILD_SETTINGS, diskBytes: 2 * GiB, revision: 1 },
              0,
            ),
            { result: undefined },
          ),
        );
        const lowered = yield* buildOnce(admin, project);
        assert.strictEqual(lowered.build.state, "succeeded");
        const kept = yield* host.entry(`${cacheOf(project)}/snapshots/kept`);
        assert.isUndefined(kept, "the old cache went before the new cap applied");
        const quota = yield* host.quotaOf(cacheOf(project));
        assert.strictEqual(quota?.bytesCap, 2 * GiB);
      }),
    ),
  );

  it.effect("keeps the cache a stopped build left as a trimmed one counts", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            // BuildKit trims to a quarter by its own records; the kernel counts a little more.
            const resting = BuildDisks.keptBytesOf(System.DEFAULT_BUILD_SETTINGS.diskBytes) * 1.1;
            yield* host.setUsage(cacheOf(project), { bytesUsed: resting, inodesUsed: 99 });
            yield* TestClock.adjust("31 minutes");
            const ended = yield* settled(operation);
            assert.strictEqual(ended.state, "failed");
            const cache = yield* host.entry(cacheOf(project));
            assert.isDefined(cache, "the next build starts warm");
          }),
        hanging(started),
        undefined,
        "1 minute",
      );
    }),
  );

  it.effect("starts cold after a build that timed out where no quota counts the cache", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const host = yield* FakeHostControl;
            yield* host.setQuotaUnavailable("ext4 without prjquota");
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            yield* TestClock.adjust("31 minutes");
            const ended = yield* settled(operation);
            assert.strictEqual(ended.state, "failed");
            assert.include(ended.error ?? "", "ran past its");
            const cache = yield* host.entry(cacheOf(project));
            assert.isUndefined(cache, "without a kernel count, dropping it is the only bound");
          }),
        hanging(started),
        undefined,
        "1 minute",
      );
    }),
  );

  it.effect("empties the cache of a failed build that ended without trimming it", () => {
    const during = { current: Option.none<Effect.Effect<void>>() };
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const warm = yield* buildOnce(admin, project);
          assert.strictEqual(warm.build.state, "succeeded");
          // Short of its cap, yet far past what a trim leaves: the builder skipped its trim.
          const untrimmed = (System.DEFAULT_BUILD_SETTINGS.diskBytes * 3) / 4;
          during.current = Option.some(
            host.setUsage(cacheOf(project), { bytesUsed: untrimmed, inodesUsed: 9 }),
          );
          const failed = yield* buildOnce(admin, project);
          assert.strictEqual(failed.build.state, "failed");
          assert.notInclude(failed.build.error ?? "", "ran out of");
          const entry = yield* host.entry(cacheOf(project));
          assert.isUndefined(entry, "nothing would have bounded it until the next build");
        }),
      failsAfter(during, "#6 ERROR: process did not complete successfully: exit code: 1\n"),
    );
  });

  it.effect("starts cold after a failed build where no quota counts the cache", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          yield* host.setQuotaUnavailable("ext4 without prjquota");
          const project = yield* TestAccess.project(org, "web");
          const ended = yield* buildOnce(admin, project);
          assert.strictEqual(ended.build.state, "failed");
          const entry = yield* host.entry(cacheOf(project));
          assert.isUndefined(entry, "a build that filled the disk leaves nothing on it");
        }),
      exits(isBuild, 1, "#6 ERROR: process did not complete successfully: exit code: 1\n"),
    ),
  );

  it.effect("leaves a cache alone when its build step runs again after a restart", () => {
    const between: { current: Effect.Effect<void> } = { current: Effect.void };
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const cap = System.DEFAULT_BUILD_SETTINGS.diskBytes;
          // By then the running builder has filled its cache to the cap.
          between.current = Effect.andThen(
            host.setUsage(cacheOf(project), { bytesUsed: cap - 1024 * 1024, inodesUsed: 9 }),
            host.addFile(`${cacheOf(project)}/snapshots/live`),
          );
          const { build } = yield* buildOnce(admin, project);
          assert.strictEqual(build.state, "succeeded");
          const live = yield* host.entry(`${cacheOf(project)}/snapshots/live`);
          assert.isDefined(live, "the rerun emptied nothing under its builder");
        }),
      undefined,
      undefined,
      undefined,
      restartsOnce(
        "expected",
        Effect.suspend(() => between.current),
      ),
    );
  });

  it.effect("reports a build refused space whose snapshot BuildKit unlinked, and starts cold", () =>
    Effect.forEach(
      [
        "#6 1.647 dd: error writing '/fill': No space left on device\n#6 1.650 dd-exit=1\n",
        "#6 0.912 cp: cannot create regular file '/out': Disk quota exceeded\n",
      ],
      (refusal) =>
        world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const host = yield* FakeHostControl;
              const project = yield* TestAccess.project(org, "web");
              const ended = yield* buildOnce(admin, project);
              assert.strictEqual(ended.build.state, "failed");
              // The kernel counts what BuildKit kept, not the step's snapshot it already unlinked.
              assert.include(ended.build.error ?? "", "The build ran out of its 20 GiB disk.");
              const entry = yield* host.entry(cacheOf(project));
              assert.isUndefined(entry, "the next build starts cold");
              const kept = yield* quotaIdOf(project);
              assert.isAtLeast(
                kept ?? 0,
                BuildDisks.FIRST_QUOTA_PROJECT,
                "the project keeps its id",
              );
              const left = yield* leftovers;
              assert.deepStrictEqual(left, CLEAN);
            }),
          // Far more output than the error's tail: the refusal is anywhere in it.
          exits(
            isBuild,
            1,
            `${refusal}${Arr.join(
              Arr.makeBy(20, (i) => `#7 0.${i} noise ${i}`),
              "\n",
            )}\n#6 ERROR: process did not complete successfully: exit code: 1\n`,
          ),
        ),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect("keeps the cache of a build that failed with room to spare warm", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const ended = yield* buildOnce(admin, project);
          assert.strictEqual(ended.build.state, "failed");
          assert.include(ended.build.error ?? "", "The build failed.");
          assert.notInclude(ended.build.error ?? "", "ran out of");
          const entry = yield* host.entry(cacheOf(project));
          assert.isDefined(entry, "its cache stays warm");
          const left = yield* leftovers;
          assert.deepStrictEqual(left, CLEAN);
        }),
      exits(isBuild, 1, "#6 1.647 make: *** [all] Error 2\n#6 ERROR: exit code: 2\n"),
    ),
  );

  it.effect("runs without a hard cap where the volumes have no project quotas", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        yield* host.setQuotaUnavailable("ext4 without prjquota");
        const project = yield* TestAccess.project(org, "web");
        const ended = yield* buildOnce(admin, project);
        assert.strictEqual(ended.build.state, "succeeded");
        const quota = yield* host.quotaOf(cacheOf(project));
        assert.isUndefined(quota);
        const left = yield* leftovers;
        assert.deepStrictEqual(left, CLEAN);
      }),
    ),
  );

  it.effect("hands the builder its scratch and cache private, each with its own quota id", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const host = yield* FakeHostControl;
            const engine = yield* Engine;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation, buildId: id } = yield* builds.create(
              admin,
              project,
              source,
            );
            yield* Deferred.await(started);
            for (const dir of [`${SCRATCH}/${id}`, `${SCRATCH}/${id}/buildkit`, cacheOf(project)]) {
              const entry = yield* host.entry(dir);
              assert.deepStrictEqual(
                entry?.type === "directory" ? [entry.uid, entry.gid, entry.mode] : entry,
                [hostUid(1000), hostGid(1000), FileMode.fromStat(0o700)],
                dir,
              );
            }
            const scratchId = yield* quotaIdOf(id);
            const cacheId = yield* quotaIdOf(project);
            assert.deepStrictEqual(
              [scratchId, cacheId],
              [BuildDisks.FIRST_QUOTA_PROJECT, BuildDisks.FIRST_QUOTA_PROJECT + 1],
            );
            const quota = yield* host.quotaOf(`${SCRATCH}/${id}`);
            assert.deepStrictEqual(
              [quota?.projectId, quota?.inodesCap],
              [scratchId, inodeCapOf(System.DEFAULT_BUILD_SETTINGS.diskBytes)],
            );
            const [builder] = yield* engine.listContainers({ [Label.kind]: "builder" });
            assert.isDefined(builder);
            yield* builds.cancel(admin, id);
            yield* settled(operation);
            const left = yield* leftovers;
            assert.deepStrictEqual(left, CLEAN);
            const entry = yield* host.entry(`${SCRATCH}/${id}`);
            assert.isUndefined(entry);
            const cache = yield* host.entry(cacheOf(project));
            assert.isDefined(cache, "the cache stays warm");
            const kept = yield* quotaIdOf(project);
            assert.strictEqual(kept, cacheId);
          }),
        hanging(started),
      );
    }),
  );

  it.effect(
    "never stops or removes a server whose image claims a build's or its operation's labels",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const engine = yield* Engine;
          const project = yield* TestAccess.project(org, "web");
          const { id, operation } = yield* buildOnce(admin, project);
          const [row] = yield* TestAccess.select`SELECT operation_id FROM build WHERE id = ${id}`;
          const opId = Ids.OperationId.make(String(row?.[0]));
          assert.strictEqual(operation.state, "done");
          const server = yield* engine.createContainer({
            name: "alloco.test.spoofing-server",
            kind: "server",
            image: FakeBuildKit.FAKE_BUILDER_IMAGE,
            user: BUILDER_USER,
            capAdd: [],
            cmd: ["serve"],
            resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024, pidsLimit: 64 },
            network: { mode: "none" },
            labels: { [Label.operation]: opId, [Label.step]: "2" },
          });
          yield* engine.startContainer(server);
          yield* BuildObjects.stopWorkers(engine, opId);
          yield* BuildObjects.removeAll(engine, opId);
          const inspected = yield* engine.inspectContainer(server);
          assert.strictEqual(inspected.state.status, "running");
          const builders = yield* BuildObjects.containersOf(engine);
          assert.isFalse(Arr.some(builders, (container) => container.id === server));
          yield* engine.removeContainer(server, { force: true });
        }),
      ),
  );

  it.effect(
    "runs one build at a time, and a cancel kills the running builder and ends the build cancelled",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        yield* world(
          ({ admin, org, published }) =>
            Effect.gen(function* () {
              const builds = yield* Builds;
              const project = yield* TestAccess.project(org, "web");
              const { operationId: operation } = yield* builds.create(admin, project, source);
              yield* Deferred.await(started);
              const busy = yield* TestAccess.refusal(builds.create(admin, project, source));
              assert.strictEqual(busy, "Conflict");
              const [row] =
                yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operation}`;
              const id = Ids.BuildId.make(String(row?.[0]));
              const before = yield* published;
              // Lists elsewhere learn of the build while it still runs, not once it ends.
              assert.include(TestAccess.since([], before), `resource.changed:${id}`);
              yield* builds.cancel(admin, id);
              const ended = yield* settled(operation);
              assert.strictEqual(ended.state, "done");
              const { value } = yield* builds.get(admin, id);
              assert.deepInclude(value, { state: "cancelled", imageAvailable: false });
              const remaining = yield* leftovers;
              assert.deepStrictEqual(remaining, CLEAN);
              const allEvents = yield* published;
              assert.include(TestAccess.since(before, allEvents), `resource.changed:${id}`);
              const again = yield* builds.cancel(admin, id);
              assert.strictEqual(again.state, "cancelled");
            }),
          hanging(started),
        );
      }),
  );

  it.effect(
    "holds a build the engine failed under until it can stop its workers, and a cancel ends it",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const control = yield* FakeEngineControl;
          const project = yield* TestAccess.project(org, "web");
          yield* (yield* BuildKit).usable;
          yield* control.disconnect;
          const { operationId: operation } = yield* builds.create(admin, project, source);
          const stuck = yield* settled(operation);
          assert.strictEqual(stuck.state, "needs_attention");
          const [row] =
            yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operation}`;
          const id = Ids.BuildId.make(String(row?.[0]));
          assert.strictEqual((yield* builds.get(admin, id)).value.state, "needs_attention");
          yield* control.reconnect;
          yield* builds.cancel(admin, id);
          const ended = yield* settled(operation);
          assert.strictEqual(ended.state, "failed");
          const log = yield* builds.log(admin, id, undefined);
          assert.isTrue(log.done);
          const cancelled = (yield* builds.get(admin, id)).value;
          assert.strictEqual(cancelled.state, "cancelled");
          assert.isNotNull(cancelled.finishedAt);
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
        }),
      ),
  );

  it.effect(
    "refuses to abandon a build with additional recorded rights and rolls back cancellation",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const control = yield* FakeEngineControl;
          const project = yield* TestAccess.project(org, "web");
          const runner = yield* OperationRunner;
          const proof = yield* (yield* Authorizer).vouch(admin, "build.list", { project });
          // @ts-expect-error -- permission to list builds does not authorize abandonment.
          expectTypeOf(runner.abandonBuildIn).toBeCallableWith(proof, 0);
          yield* (yield* BuildKit).usable;
          yield* control.disconnect;
          const { operationId, buildId } = yield* builds.create(admin, project, source);
          assert.strictEqual((yield* settled(operationId)).state, "needs_attention");
          yield* control.reconnect;
          yield* TestStore.write(
            WriteSql.use(
              (sql) => sql`
          UPDATE operation SET input_json = json_insert(input_json, '$.requiredChecks[#]',
            json('{"action":"node.settings.update","targets":{}}')) WHERE id = ${operationId}
        `,
            ),
          );
          const refused = yield* TestAccess.refusal(builds.cancel(admin, buildId));
          assert.strictEqual(refused, "NotFound");
          const row = yield* (yield* ReadDb).read(BuildRows.rowOf(buildId));
          assert.isNull(row.cancel_requested_at);
          assert.strictEqual(row.operation_state, "needs_attention");
        }),
      ),
  );

  it.effect("cancels a stuck build after its organisation turned to recipes only", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const control = yield* FakeEngineControl;
        const project = yield* TestAccess.project(org, "web");
        yield* (yield* BuildKit).usable;
        yield* control.disconnect;
        const { operationId: operation } = yield* builds.create(admin, project, source);
        assert.strictEqual((yield* settled(operation)).state, "needs_attention");
        const [row] =
          yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operation}`;
        const id = Ids.BuildId.make(String(row?.[0]));
        yield* control.reconnect;
        yield* (yield* CommitCoordinator).commit(
          WriteSql.use((sql) =>
            Effect.as(sql`UPDATE organisation SET recipes_only = 1 WHERE id = ${org}`, {
              result: undefined,
            }),
          ),
        );
        const refused = yield* TestAccess.refusal(builds.create(admin, project, source));
        assert.strictEqual(refused, "Forbidden", "a new build is refused");
        yield* builds.cancel(admin, id);
        assert.strictEqual((yield* settled(operation)).state, "failed");
        assert.strictEqual((yield* builds.get(admin, id)).value.state, "cancelled");
      }),
    ),
  );

  it.effect(
    "refuses a build on a node whose builder probe failed, and takes one once it passes",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const buildKit = yield* BuildKit;
          const fake = yield* FakeBuildKit.FakeBuildKitControl;
          const project = yield* TestAccess.project(org, "web");
          yield* fake.setProbe({ usable: false, detail: "no user namespaces here" });
          yield* buildKit.probe;
          const refused = yield* Effect.flip(builds.create(admin, project, source));
          assert.include(refused, {
            _tag: "Conflict",
            code: "builds_disabled",
            detail: "no user namespaces here",
          });
          const none = yield* TestAccess.select`SELECT count(*) FROM build`;
          assert.deepStrictEqual(none, [[0]]);
          yield* fake.setProbe({ usable: true, detail: "BuildKit starts" });
          yield* buildKit.probe;
          const { build } = yield* buildOnce(admin, project);
          assert.strictEqual(build.state, "succeeded");
        }),
      ),
  );

  it.effect(
    "refuses a token beyond its grants, offering to extend it, and builds for one within",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "web");
          const viewing = yield* TestAccess.agent(admin, [
            { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
          ]);
          const refused = yield* Effect.flip(builds.create(viewing, project, source));
          if (refused._tag !== "Forbidden") return assert.fail(`refused with ${refused._tag}`);
          assert.deepStrictEqual(refused.missing, [
            {
              kind: "permission",
              permission: "servers.custom",
              scope: Access.projectScope(project),
            },
          ]);
          assert.isNotNull(refused.extendUrl, "its owner holds what it lacks");
          const none = yield* TestAccess.select`SELECT count(*) FROM build`;
          assert.deepStrictEqual(none, [[0]]);
          const agent = yield* TestAccess.agent(admin, [
            { scope: Access.projectScope(project), permission: "servers.custom" },
          ]);
          const { operationId: operation } = yield* builds.create(agent, project, source);
          const ended = yield* settled(operation);
          assert.strictEqual(ended.state, "done");
          const listed = yield* builds.list(admin, project, { limit: 50 });
          assert.deepStrictEqual(
            Arr.map(listed.value.builds, (build) => [build.state, build.actor]),
            [["succeeded", `token:${agent.kind === "token" ? agent.id : ""}`]],
          );
        }),
      ),
  );

  it.effect(
    "hands the token to git alone and keeps it out of the journal, the log and BuildKit",
    () =>
      world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const project = yield* TestAccess.project(org, "web");
            const git = yield* integration(org, "git", "https://github.com/acme", "robot:hunter2");
            const { id, build } = yield* buildOnce(admin, project, {
              ...source,
              integrationId: git,
            });
            assert.strictEqual(build.state, "succeeded");
            const bodies = yield* createdBodies;
            const fetch = Arr.findFirst(bodies, ({ resolved }) => isFetch(resolved));
            assert.isTrue(Option.isSome(fetch));
            if (Option.isNone(fetch)) return;
            assert.includeMembers(
              [...envLines(fetch.value.resolved.process)],
              [
                "GIT_USER=robot",
                "GIT_TOKEN=hunter2",
                "ALLOCO_CREDENTIAL_URL=https://github.com/acme",
              ],
            );
            const others = Arr.filter(bodies, ({ resolved }) => !isFetch(resolved));
            assert.isFalse(Str.includes("hunter2")(canonicalJson(Arr.map(others, revealed))));
            const journal = yield* TestAccess.select`
                SELECT checkpoint_json FROM operation_step
                UNION ALL SELECT input_json FROM operation
                UNION ALL SELECT coalesce(error, '') FROM build
              `;
            const written = canonicalJson(journal);
            assert.notInclude(written, "hunter2");
            assert.include(written, "[alloco_secret]");
            const log = yield* builds.log(admin, id, undefined);
            assert.notInclude(canonicalJson(log), "hunter2");
          }),
        // A careless helper prints what it was handed.
        (resolved) =>
          Effect.succeed(
            isFetch(resolved)
              ? Option.map(FakeBuildKit.succeeded(resolved), (outcome) => ({
                  ...outcome,
                  logs: `${Arr.join(Arr.filter(envLines(resolved.process), Str.startsWith("GIT_")), "\n")}\nrobot:hunter2\n${outcome.logs}`,
                }))
              : Option.none(),
          ),
      ),
  );

  it.effect(
    "runs each build at the node's limits then, checked against its organisation's budget",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          const project = yield* TestAccess.project(org, "web");
          yield* commits.commit(
            Effect.as(
              BuildSettings.write(
                {
                  cpuMillis: 3000,
                  memoryBytes: 6 * GiB,
                  diskBytes: 10 * GiB,
                  timeoutMinutes: 5,
                  revision: 1,
                },
                0,
              ),
              { result: undefined },
            ),
          );
          const first = yield* buildOnce(admin, project);
          assert.strictEqual(first.build.state, "succeeded");
          const bodies = yield* createdBodies;
          const buildKit = Arr.findLast(bodies, ({ resolved }) => isBuild(resolved));
          assert.isTrue(Option.isSome(buildKit));
          if (Option.isNone(buildKit)) return;
          assert.include(buildKit.value.resolved.limits, {
            cpuQuotaMicros: 300_000,
            memoryBytes: 6 * GiB,
          });

          yield* commits.commit(
            Effect.as(
              BuildSettings.write(
                { ...System.DEFAULT_BUILD_SETTINGS, memoryBytes: 64 * GiB, revision: 2 },
                0,
              ),
              { result: undefined },
            ),
          );
          const over = yield* buildOnce(admin, project);
          assert.strictEqual(over.operation.state, "failed");
          assert.strictEqual(over.build.state, "failed");
          assert.include(over.build.error ?? "", "MiB of memory left");
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
        }),
      ),
  );

  it.effect(
    "keeps the images live units run and the five newest, and reads an old build's log from its journal",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const engine = yield* Engine;
          const commits = yield* CommitCoordinator;
          const project = yield* TestAccess.project(org, "web");
          const first = yield* buildOnce(admin, project);
          const unit = yield* TestAccess.unit(project, "app");
          const spec = yield* Ids.make("spc");
          yield* commits.commit(
            WriteSql.use((sql) =>
              Effect.as(
                Effect.andThen(
                  sql`
                    INSERT INTO effective_spec
                      (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
                    VALUES (${spec}, ${unit}, '', ${first.build.imageId ?? ""}, '{}', 'h', 0)
                  `,
                  sql`UPDATE unit SET desired_spec_id = ${spec} WHERE id = ${unit}`,
                ),
                { result: undefined },
              ),
            ),
          );
          // A millisecond apart, so their order is their time, never their IDs'.
          const later = yield* Effect.forEach(
            Arr.range(1, 8),
            () => Effect.andThen(TestClock.adjust(1), buildOnce(admin, project)),
            { concurrency: 1 },
          );
          const listed = yield* builds.list(admin, project, { limit: 50 });
          const available = Arr.map(listed.value.builds, (build) => [
            build.id,
            build.imageAvailable,
          ]);
          const ids = [first.id, ...Arr.map(later, (each) => each.id)];
          assert.deepStrictEqual(
            available,
            Arr.reverse(
              Arr.map(ids, (id, index) => [
                id,
                index === 0 || index >= ids.length - BuildRows.KEEP_PER_PROJECT,
              ]),
            ),
          );
          const pruned = yield* TestAccess.refusal(
            engine.inspectImage(imageTag(ids[1] ?? first.id)),
          );
          assert.strictEqual(pruned, "EngineNotFound");
          yield* engine.inspectImage(imageTag(first.id));
          // Nine builds since: its lines left this process's memory, its journal keeps the tail.
          const log = yield* builds.log(admin, first.id, undefined);
          assert.includeMembers(
            Arr.map(log.entries, (entry) => entry.text),
            ["fetching the source", "#2 exporting to oci image format"],
          );
          assert.deepInclude(log, { done: true });
        }),
      ),
  );

  it.effect("clears every build cache once the running build ends", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const hang = hanging(started);
      let first = true;
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            const other = yield* TestAccess.project(org, "other");
            yield* host.addDirectory(cacheOf(other));
            const { buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);

            const clearing = yield* builds.clearCache(admin);
            yield* TestClock.adjust("1 minute");
            const [waiting] =
              yield* TestAccess.select`SELECT state FROM operation WHERE id = ${clearing}`;
            assert.deepStrictEqual(waiting, ["running"]);
            const kept = yield* host.entry(cacheOf(other));
            assert.isDefined(kept, "nothing is removed under a running build");

            yield* builds.cancel(admin, buildId);
            yield* TestClock.adjust("1 second");
            assert.strictEqual((yield* settled(clearing)).state, "done");
            for (const cleared of [project, other]) {
              const entry = yield* host.entry(cacheOf(cleared));
              assert.isUndefined(entry);
            }
            const { build } = yield* buildOnce(admin, project);
            assert.strictEqual(build.state, "succeeded");
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        (body) => {
          if (!isBuild(body) || !first) return Effect.succeedNone;
          first = false;
          return hang(body);
        },
      );
    }),
  );

  it.effect(
    "finishes a clear that a restart stopped halfway, and holds new builds until then",
    () => {
      const removed: { current: Effect.Effect<void> } = { current: Effect.void };
      return world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const operationRunner = yield* OperationRunner;
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            const other = yield* TestAccess.project(org, "other");
            for (const dir of ["", "/cache"]) yield* host.addDirectory(`${VOLUMES}/.builds${dir}`);
            for (const each of [project, other]) yield* host.addDirectory(cacheOf(each));
            removed.current = Effect.asVoid(host.removeTree(cacheOf(project)));

            const clearing = yield* builds.clearCache(admin);
            yield* settled(clearing);
            const half = yield* host.entry(cacheOf(other));
            assert.isDefined(half);
            const refused = yield* Effect.flip(builds.create(admin, project, source));
            assert.deepInclude(refused, { _tag: "Conflict", code: "build_busy" });

            const resumed = yield* operationRunner.resumeAll;
            assert.deepStrictEqual(resumed, [clearing]);
            const { build } = yield* buildOnce(admin, project);
            assert.strictEqual(build.state, "succeeded", "the build waited for the clear");
            assert.strictEqual((yield* settled(clearing)).state, "done");
            const entry = yield* host.entry(cacheOf(other));
            assert.isUndefined(entry);
          }),
        undefined,
        undefined,
        undefined,
        stopsClearing(removed),
      );
    },
  );

  it.effect("sweeps what finished builds and deleted projects left, and nothing in use", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const engine = yield* Engine;
            const host = yield* FakeHostControl;
            const commits = yield* CommitCoordinator;
            const project = yield* TestAccess.project(org, "web");
            const gone = yield* TestAccess.project(org, "gone");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const finished = yield* built(project, "succeeded");
            // What a crash between a build's end and its cleanup leaves: its scratch, its quota id,
            // and a builder of its ended operation; and the cache of a project deleted since.
            yield* host.addDirectory(`${SCRATCH}/${finished}`);
            yield* host.addDirectory(cacheOf(gone));
            yield* commits.commit(
              WriteSql.use((sql) =>
                Effect.as(
                  Effect.andThen(
                    sql`
                      INSERT INTO build_quota (owner_id, quota_project_id, created_at)
                      VALUES (${finished}, ${2 ** 31}, 0), (${gone}, ${2 ** 31 + 1}, 0)
                    `,
                    sql`UPDATE project SET deleted_at = 1 WHERE id = ${gone}`,
                  ),
                  { result: undefined },
                ),
              ),
            );
            const endedOperation = yield* Ids.make("op");
            yield* engine.createContainer({
              name: "alloco.test.left-builder",
              kind: "builder",
              image: FakeBuildKit.FAKE_BUILDER_IMAGE,
              user: BUILDER_USER,
              resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024, pidsLimit: 64 },
              network: { mode: "none" },
              labels: { [Label.operation]: endedOperation, [Label.step]: "2" },
            });
            const before = yield* leftovers;
            assert.deepInclude(before, { containers: 2, scratches: 2, scratchIds: 2 });
            yield* sweep;
            // The running build keeps its builder and scratch; what the finished one left goes.
            const left = yield* leftovers;
            assert.deepStrictEqual(left, {
              locks: 1,
              containers: 1,
              scratches: 1,
              scratchIds: 1,
            });
            const entry = yield* host.entry(cacheOf(gone));
            assert.isUndefined(entry);
            const goneId = yield* quotaIdOf(gone);
            assert.isUndefined(goneId);
            const liveCache = yield* host.entry(cacheOf(project));
            assert.isDefined(liveCache, "a live project keeps its cache");
            const liveId = yield* quotaIdOf(project);
            assert.isDefined(liveId);
            const [row] =
              yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operation}`;
            yield* builds.cancel(admin, Ids.BuildId.make(String(row?.[0])));
            yield* settled(operation);
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        hanging(started),
      );
    }),
  );

  it.effect("leaves the BuildKit probe's exited container to the probe reading it", () =>
    world(() =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        // The probe's builder has exited and its logs are not read yet when a sweep comes by.
        const probe = yield* engine.createContainer({
          name: objectName(engine.installation, "builder-probe"),
          kind: "builder",
          image: FakeBuildKit.FAKE_BUILDER_IMAGE,
          user: BUILDER_USER,
          resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024, pidsLimit: 64 },
          network: { mode: "none" },
        });
        yield* sweep;
        const kept = yield* BuildObjects.containersOf(engine);
        assert.deepStrictEqual(
          Arr.map(kept, (container) => container.id),
          [probe],
        );
        yield* engine.removeContainer(probe, { force: true });
      }),
    ),
  );

  it.effect("discards a failed build's scratch and image by itself", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const engine = yield* Engine;
          const project = yield* TestAccess.project(org, "web");
          const { operationId: operation } = yield* builds.create(admin, project, source);
          const failed = yield* settled(operation);
          assert.strictEqual(failed.state, "failed");
          assert.strictEqual(failedStep(failed), "build.buildkit");
          const id = yield* buildOf(operation);
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
          const image = yield* TestAccess.refusal(engine.inspectImage(imageTag(id)));
          assert.strictEqual(image, "EngineNotFound");
          const build = yield* builds.get(admin, id);
          assert.isFalse(build.value.imageAvailable);
          assert.isNotNull(build.value.finishedAt);
        }),
      undefined,
      dropsFirstLoad,
    ),
  );

  it.effect("runs no build on a builds network another installation made", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        yield* (yield* FakeEngineControl).plantForeignNetwork(
          BuildObjects.networkName(engine.installation),
          { [Label.installation]: "other", [Label.kind]: "build-network" },
        );
        const project = yield* TestAccess.project(org, "web");
        const { operation } = yield* buildOnce(admin, project);
        assert.strictEqual(operation.state, "failed");
        assert.strictEqual(failedStep(operation), "build.prepare");
        assert.include(operation.error ?? "", "this installation did not make");
        const containers = yield* BuildObjects.containersOf(engine);
        assert.deepStrictEqual(containers, [], "nothing joined the foreign network");
      }),
    ),
  );

  it.effect("fails a build whose load the engine refuses, keeping the engine's words its own", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "web");
          const { operationId: operation, buildId: id } = yield* builds.create(
            admin,
            project,
            source,
          );
          const failed = yield* settled(operation);
          assert.strictEqual(failed.state, "failed");
          assert.strictEqual(failedStep(failed), "build.cleanup");
          const build = (yield* builds.get(admin, id)).value;
          assert.strictEqual(build.error, "The engine could not load the built image.");
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
        }),
      undefined,
      failsFirstLoad,
    ),
  );

  it.effect("fails a build whose image was still arriving when alloco restarted", () =>
    Effect.gen(function* () {
      const loads = yield* Ref.make(0);
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const project = yield* TestAccess.project(org, "web");
            const { operation, build } = yield* buildOnce(admin, project);
            assert.strictEqual(operation.state, "failed");
            assert.deepInclude(build, {
              state: "failed",
              error: "Alloco restarted while it received the built image. Run the build again.",
              imageAvailable: false,
            });
            const loaded = yield* Ref.get(loads);
            assert.strictEqual(loaded, 1, "the pipe has no image to load again");
            const left = yield* leftovers;
            assert.deepStrictEqual(left, CLEAN);
          }),
        undefined,
        countsLoads(loads),
        undefined,
        restartsOnce("arriving"),
      );
    }),
  );

  it.effect("says that a restart lost a small image, which ended with its builder", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "web");
          const { build } = yield* buildOnce(admin, project);
          assert.deepInclude(build, {
            state: "failed",
            error: "Alloco restarted while it received the built image. Run the build again.",
          });
        }),
      undefined,
      (engine) =>
        Effect.succeed({
          ...engine,
          loadImage: () => EngineError.make({ operation: "load image", detail: "empty" }),
        }),
      undefined,
      restartsOnce("expected"),
    ),
  );

  it.effect("never loads again an image the engine loaded before alloco restarted", () =>
    Effect.gen(function* () {
      const loads = yield* Ref.make(0);
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const project = yield* TestAccess.project(org, "web");
            const { id, operation, build } = yield* buildOnce(admin, project);
            assert.strictEqual(operation.state, "done");
            assert.strictEqual(build.state, "succeeded");
            assert.strictEqual(build.imageBytes, FakeBuildKit.fakeImage(id).bytes.length);
            const loaded = yield* Ref.get(loads);
            assert.strictEqual(loaded, 1);
            const left = yield* leftovers;
            assert.deepStrictEqual(left, CLEAN);
          }),
        undefined,
        countsLoads(loads),
        undefined,
        restartsOnce("settled"),
      );
    }),
  );

  it.effect("stops a builder whose image outgrows the build's disk while it arrives", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const disks = yield* BuildDisks.BuildDisks;
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation, buildId: id } = yield* builds.create(
              admin,
              project,
              source,
            );
            yield* Deferred.await(started);
            const large = Object.defineProperty(new Uint8Array(1), "length", {
              value: System.DEFAULT_BUILD_SETTINGS.diskBytes + 1,
            });
            yield* host.feedPipe(`${disks.pipeOf(id)}/image`, large);
            const ended = yield* settled(operation);
            assert.strictEqual(ended.state, "failed");
            const build = (yield* builds.get(admin, id)).value;
            assert.include(build.error ?? "", "The built image is larger than the build's");
            const left = yield* leftovers;
            assert.deepStrictEqual(left, CLEAN);
          }),
        hanging(started),
      );
    }),
  );

  it.effect("trusts only a complete image list to say that a build lost its image", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const engine = yield* Engine;
        const project = yield* TestAccess.project(org, "web");
        const lost = yield* buildOnce(admin, project);
        const kept = yield* buildOnce(admin, project);
        yield* engine.removeImage(imageTag(lost.id));
        const deployable = Effect.map(
          builds.list(admin, project, { limit: 50, deployable: true }),
          ({ value }) => Arr.map(value.builds, (build) => build.id),
        );

        const away = Effect.fail(offline("list images"));
        yield* Effect.flip(markLostOn({ ...engine, listImages: away }));
        yield* Effect.flip(markLostOn({ ...engine, listImageTags: () => away }));
        yield* markLostOn({
          ...engine,
          listImages: Effect.succeed([]),
          listImageTags: () => Effect.succeed([]),
        });
        const before = yield* deployable;
        assert.sameMembers(before, [kept.id, lost.id]);

        yield* markLostOn(engine);
        const after = yield* deployable;
        assert.deepStrictEqual(after, [kept.id]);
        const { value } = yield* builds.get(admin, lost.id);
        assert.deepInclude(value, { state: "succeeded", imageAvailable: false });
      }),
    ),
  );

  it.effect("never sweeps the image of a build that succeeded before its cleanup failed", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const engine = yield* Engine;
          const project = yield* TestAccess.project(org, "web");
          const { operationId: operation } = yield* builds.create(admin, project, source);
          const failed = yield* settled(operation);
          assert.strictEqual(failed.state, "failed");
          assert.strictEqual(failedStep(failed), "build.cleanup");
          const id = yield* buildOf(operation);
          yield* sweep;
          const build = (yield* builds.get(admin, id)).value;
          assert.deepInclude(build, { state: "succeeded", imageAvailable: true });
          yield* engine.inspectImage(build.imageId ?? "");
          yield* engine.inspectImage(imageTag(id));
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
        }),
      undefined,
      dropsCleanup,
    ),
  );

  it.effect("cancels a build whose image load never ends, freeing the node", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const engine = yield* Engine;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(entered);
            const id = yield* buildOf(operation);
            yield* builds.cancel(admin, id);
            yield* TestClock.adjust("1 second");
            const ended = yield* settled(operation);
            assert.strictEqual(ended.state, "done");
            const build = (yield* builds.get(admin, id)).value;
            assert.deepInclude(build, { state: "cancelled", imageAvailable: false });
            assert.include(build.error ?? "", "while its image loaded");
            const image = yield* TestAccess.refusal(engine.inspectImage(imageTag(id)));
            assert.strictEqual(image, "EngineNotFound");
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        undefined,
        stallsLoad(entered),
      );
    }),
  );

  it.effect("fails a build whose image load outlives the build's time limit", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(entered);
            const waiting = yield* Effect.forkChild(settled(operation));
            yield* TestClock.adjust("29 minutes");
            assert.isUndefined(waiting.pollUnsafe());
            yield* TestClock.adjust("1 minute");
            const ended = yield* Fiber.join(waiting);
            assert.strictEqual(ended.state, "failed");
            const id = yield* buildOf(operation);
            const build = (yield* builds.get(admin, id)).value;
            // Operations says what Builds says: the operation failed with the build's own error.
            assert.strictEqual(ended.error, build.error);
            assert.strictEqual(build.state, "failed");
            assert.include(build.error ?? "", "ran past its 30-minute limit");
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        undefined,
        stallsLoad(entered),
        "1 minute",
      );
    }),
  );

  it.effect("removes a late-tagged image of a cancelled load at the next build's cleanup", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const engine = yield* Engine;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(entered);
            const id = yield* buildOf(operation);
            yield* builds.cancel(admin, id);
            yield* TestClock.adjust("1 second");
            assert.strictEqual((yield* settled(operation)).state, "done");
            yield* Deferred.succeed(finish, undefined);
            const late = yield* engine
              .inspectImage(imageTag(id))
              .pipe(Effect.retry({ times: 100 }), Effect.option);
            assert.isTrue(Option.isSome(late));
            const { operationId: next } = yield* builds.create(admin, project, source);
            yield* TestClock.adjust("1 second");
            yield* settled(next);
            const image = yield* TestAccess.refusal(engine.inspectImage(imageTag(id)));
            assert.strictEqual(image, "EngineNotFound");
          }),
        undefined,
        tagsLate(entered, finish),
      );
    }),
  );

  it.effect("finishes discarding a failed build's image after its first removal fails", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const operationRunner = yield* OperationRunner;
          const engine = yield* Engine;
          const project = yield* TestAccess.project(org, "web");
          const { operationId: operation } = yield* builds.create(admin, project, source);
          const stuck = yield* settled(operation);
          assert.strictEqual(stuck.state, "needs_attention");
          assert.strictEqual(failedStep(stuck), "build.buildkit");
          assert.include(stuck.error ?? "", "abandon cleanup failed");
          const id = yield* buildOf(operation);
          yield* engine.inspectImage(imageTag(id));
          const abandoned = yield* operationRunner.recover(admin, operation, "abandon");
          assert.strictEqual(abandoned.state, "failed");
          const image = yield* TestAccess.refusal(engine.inspectImage(imageTag(id)));
          assert.strictEqual(image, "EngineNotFound");
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
        }),
      undefined,
      (engine) => Effect.flatMap(dropsFirstLoad(engine), dropsFirstRemoval),
    ),
  );

  it.effect("settles a cancelled fetch whose container is gone as cancelled and cleans up", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const holdFetch: Script = (body) =>
        isFetch(body)
          ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
          : Effect.succeedNone;
      const deadLogsOnFetch = fetchLogsFail((id) =>
        EngineNotFound.make({ operation: "logs", kind: "container", id }),
      );
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const id = yield* buildOf(operation);
            yield* builds.cancel(admin, id);
            const ended = yield* settled(operation);
            assert.strictEqual(ended.state, "done");
            const build = (yield* builds.get(admin, id)).value;
            assert.deepInclude(build, { state: "cancelled", imageAvailable: false });
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        holdFetch,
        deadLogsOnFetch,
      );
    }),
  );

  it.effect(
    "keeps uncancelled fetch failures truthful: vanished logs fail the build, unrelated engine errors its operation",
    () =>
      Effect.gen(function* () {
        const deadLogsOnFetch = fetchLogsFail((id) =>
          EngineNotFound.make({ operation: "logs", kind: "container", id }),
        );
        yield* world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const project = yield* TestAccess.project(org, "web");
              const { operation, build } = yield* buildOnce(admin, project);
              assert.strictEqual(operation.state, "failed");
              assert.strictEqual(build.state, "failed");
              assert.include(build.error ?? "", "could not be fetched");
              const remaining = yield* leftovers;
              assert.deepStrictEqual(remaining, CLEAN);
            }),
          undefined,
          deadLogsOnFetch,
        );

        const unrelatedConflictOnFetch = fetchLogsFail((id) =>
          EngineConflict.make({
            operation: "logs",
            detail: `Container ${id} writes to a file. Read its logs instead.`,
          }),
        );
        yield* world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const builds = yield* Builds;
              const project = yield* TestAccess.project(org, "web");
              const { operationId: operation } = yield* builds.create(admin, project, source);
              const failed = yield* settled(operation);
              assert.strictEqual(failed.state, "failed");
              assert.strictEqual(failedStep(failed), "build.fetch");
              assert.include(failed.error ?? "", "writes to a file. Read its logs instead.");
              const id = yield* buildOf(operation);
              const build = (yield* builds.get(admin, id)).value;
              assert.isNotNull(build.finishedAt);
              // The node ended it over a failure: failed, saying why, never "cancelled".
              assert.strictEqual(build.state, "failed");
              assert.include(build.error ?? "", "writes to a file. Read its logs instead.");
            }),
          undefined,
          unrelatedConflictOnFetch,
        );
      }),
  );

  it.effect(
    "falls back to kill when stopWorkers races a created worker that started before removal",
    () =>
      world(({ org }) =>
        Effect.gen(function* () {
          const engine = yield* Engine;
          const opId = yield* Ids.make("op");
          const createdId = yield* engine.createContainer({
            name: `alloco.test.${opId}.1`,
            kind: "builder",
            image: FakeBuildKit.FAKE_BUILDER_IMAGE,
            user: BUILDER_USER,
            capAdd: [],
            cmd: ["sh", "-c", "sleep 60"],
            resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024, pidsLimit: 64 },
            network: { mode: "none" },
            labels: { [Label.operation]: opId, [Label.step]: "1" },
          });
          // Simulate container starting right between listContainers ("created") and removeContainer.
          yield* engine.startContainer(createdId);
          const calls: Array<string> = [];
          const racingEngine = {
            ...engine,
            listContainers: () =>
              Effect.succeed([
                {
                  id: createdId,
                  name: `alloco.test.${opId}.1`,
                  image: FakeBuildKit.FAKE_BUILDER_IMAGE,
                  state: "created" as const,
                  labels: { [Label.operation]: opId, [Label.step]: "1", [Label.kind]: "builder" },
                },
              ]),
            removeContainer: (id: typeof createdId, options?: { readonly force?: boolean }) => {
              calls.push(`remove:${String(options?.force === true)}`);
              return engine.removeContainer(id, options);
            },
            killContainer: (id: typeof createdId, signal?: string) => {
              calls.push("kill");
              return engine.killContainer(id, signal);
            },
          };
          yield* BuildObjects.stopWorkers(racingEngine, opId);
          assert.deepStrictEqual(calls, ["remove:false", "kill"]);
          const inspected = yield* engine.inspectContainer(createdId);
          assert.strictEqual(inspected.state.status, "exited");
          assert.strictEqual(org.startsWith("org_"), true);
        }),
      ),
  );
});
