import { Access, Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import { ApprovalRequired } from "#access/Errors.ts";
import { Organisations } from "#access/Organisations.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Engine } from "#engine/Engine.ts";
import { EngineConflict, EngineError, EngineOffline } from "#engine/Errors.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import type { CreateBody } from "#engine/Hardening.ts";
import { Label } from "#engine/Labels.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import { BUILDER_USER, BuildKit, imageTag, readerSpec } from "./BuildKit.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import { Builds } from "./Builds.ts";
import * as BuildSettings from "./BuildSettings.ts";
import * as FakeBuildKit from "./FakeBuildKit.ts";
import { built, type Decorate, REPOSITORY, type Script, settled, world } from "./TestBuilds.ts";

const isApprovalRequired = Schema.is(ApprovalRequired);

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
      const sql = yield* SqlClient.SqlClient;
      const sealed =
        token === undefined
          ? null
          : yield* secrets.createVersion({
              scope: `org:${org}`,
              keyName: "token",
              plaintext: Redacted.make(token),
            });
      yield* sql`
        INSERT INTO integrations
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

/** Starts a build and waits for its operation to settle: the build as it ended. */
const buildOnce = Effect.fn("buildOnce")(function* (
  principal: Principal,
  project: Ids.ProjectId,
  from: typeof source & { readonly integrationId?: Ids.IntegrationId } = source,
) {
  const builds = yield* Builds;
  const { operationId: operation, buildId: id } = yield* builds.create(principal, project, from);
  const ended = yield* settled(operation);
  return { id, operation: ended, build: (yield* builds.get(principal, id)).value };
});

/** What a build leaves behind: locks, builder containers and scratch volumes. */
const leftovers = Effect.gen(function* () {
  const engine = yield* Engine;
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_locks`;
  const containers = yield* BuildObjects.containersOf(engine);
  const volumes = yield* engine.listVolumes({ [Label.kind]: "build-scratch" });
  return {
    locks: locks.length,
    containers: containers.length,
    volumes: volumes.length,
  };
});

const CLEAN = { locks: 0, containers: 0, volumes: 0 };

const isBuild = FakeBuildKit.isBuildKit;
const isFetch = (body: CreateBody) =>
  Option.isSome(FakeBuildKit.buildOf(body)) && !FakeBuildKit.isBuildKit(body);

const exits =
  (pick: (body: CreateBody) => boolean, exitCode: number, logs: string): Script =>
  (body) =>
    Effect.succeed(pick(body) ? Option.some({ exitCode, logs }) : Option.none());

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

/** The engine drops the first look at a loaded build image, after the load itself landed. */
const dropsFirstInspect: Decorate = (engine) =>
  Effect.map(Ref.make(true), (armed) => ({
    ...engine,
    inspectImage: (ref) =>
      Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
        first && isBuiltTag(ref) ? Effect.fail(offline("inspect image")) : engine.inspectImage(ref),
      ),
  }));

/** The engine drops the build cleanup's first listing of build volumes, after the image loaded. */
const dropsCleanup: Decorate = (engine) =>
  Effect.map(Ref.make<"waiting" | "loaded" | "dropped">("waiting"), (phase) => ({
    ...engine,
    inspectImage: (ref) =>
      Effect.andThen(
        isBuiltTag(ref)
          ? Ref.update(phase, (now) => (now === "waiting" ? "loaded" : now))
          : Effect.void,
        engine.inspectImage(ref),
      ),
    listVolumes: (labels) =>
      Effect.flatMap(Ref.get(phase), (now) =>
        now === "loaded" && labels?.[Label.build] !== undefined
          ? Effect.andThen(Ref.set(phase, "dropped"), Effect.fail(offline("list volumes")))
          : engine.listVolumes(labels),
      ),
  }));

/** The engine takes a build image's upload and never answers, as a stuck daemon would. */
const stallsLoad =
  (entered: Deferred.Deferred<void>): Decorate =>
  (engine) =>
    Effect.succeed({
      ...engine,
      loadImage: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never),
    });

/** The engine fails the first removal of a build image, as a daemon gone for a moment would. */
const dropsFirstRemoval: Decorate = (engine) =>
  Effect.map(Ref.make(true), (armed) => ({
    ...engine,
    removeImage: (ref) =>
      Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
        first && isBuiltTag(ref) ? Effect.fail(offline("remove image")) : engine.removeImage(ref),
      ),
  }));

/**
 * The engine reads the first build image's whole upload, answers nothing, and tags the image only
 * once `finish` opens: a daemon that completes an import alloco stopped waiting on.
 */
const tagsLate =
  (entered: Deferred.Deferred<void>, finish: Deferred.Deferred<void>): Decorate =>
  (engine) =>
    Effect.map(Ref.make(true), (armed) => ({
      ...engine,
      loadImage: (tar) =>
        Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
          first
            ? Effect.gen(function* () {
                const bytes = yield* Stream.runCollect(tar);
                yield* Deferred.await(finish).pipe(
                  Effect.andThen(engine.loadImage(Stream.fromIterable(bytes))),
                  Effect.ignore,
                  Effect.forkDetach,
                );
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              })
            : engine.loadImage(tar),
        ),
    }));

/** The engine answers the first build image upload with a 500, as a daemon in trouble would. */
const failsFirstLoad: Decorate = (engine) =>
  Effect.map(Ref.make(true), (armed) => ({
    ...engine,
    loadImage: (tar) =>
      Effect.flatMap(Ref.getAndSet(armed, false), (first) =>
        first
          ? Effect.fail(
              EngineError.make({ operation: "load image", status: 500, detail: "fixture" }),
            )
          : engine.loadImage(tar),
      ),
  }));

/** The step a failure that ended its operation stopped at. */
const failedStep = (operation: {
  readonly steps: ReadonlyArray<{ readonly state: string; readonly tag: string }>;
}) =>
  Arr.findFirst(operation.steps, (step) => step.state === "failed").pipe(
    Option.map((step) => step.tag),
    Option.getOrNull,
  );

const buildOf = Effect.fn("buildOf")(function* (operation: Ids.OperationId) {
  const [row] = yield* TestAccess.select`SELECT id FROM builds WHERE operation_id = ${operation}`;
  return Ids.BuildId.make(String(row?.[0]));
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

  it.effect("lists a project's builds newest first, each in the state its outcome gives", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "web");
        const running = yield* built(project);
        const done = yield* built(project, "succeeded");
        const listed = yield* builds.list(admin, project);
        assert.deepStrictEqual(
          Arr.map(listed.value, (build) => [build.id, build.state, build.imageAvailable]),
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
        const none = yield* TestAccess.select`SELECT count(*) FROM builds`;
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
        // The archive named `alloco:0.1` in its manifest and its index: neither reached Docker.
        const forged = yield* TestAccess.refusal(engine.inspectImage("alloco:0.1"));
        assert.strictEqual(forged, "EngineNotFound");
        const remaining = yield* leftovers;
        assert.deepStrictEqual(remaining, CLEAN);

        const bodies = yield* createdBodies;
        const fetch = Arr.findFirst(bodies, ({ body }) => isFetch(body));
        const buildKit = Arr.findFirst(bodies, ({ body }) => isBuild(body));
        assert.isTrue(Option.isSome(fetch) && Option.isSome(buildKit));
        if (Option.isNone(fetch) || Option.isNone(buildKit)) return;
        assert.includeMembers(
          [...fetch.value.body.Env],
          [`ALLOCO_REF=v1.2`, `ALLOCO_CONTEXT=.`, "ALLOCO_RESOLVE=github.com:443:192.0.2.10"],
        );
        assert.isFalse(Arr.some(fetch.value.body.Env, Str.startsWith("GIT_TOKEN=")));
        assert.strictEqual(fetch.value.body.HostConfig.NetworkMode, "alloco.test.builds");
        assert.strictEqual(buildKit.value.body.User, "1000:1000");
        assert.deepStrictEqual(buildKit.value.body.HostConfig.CapAdd, ["SETUID", "SETGID"]);
        assert.include(buildKit.value.body.HostConfig.SecurityOpt, "seccomp=unconfined");
        assert.deepStrictEqual(fetch.value.body.HostConfig.CapAdd, []);
        assert.include(fetch.value.body.HostConfig.SecurityOpt, "no-new-privileges=true");
        assert.strictEqual(
          buildKit.value.body.HostConfig.Memory,
          System.DEFAULT_BUILD_SETTINGS.memoryBytes,
        );
        assert.strictEqual(buildKit.value.body.HostConfig.PidsLimit, 512);

        const log = yield* builds.log(admin, id, undefined);
        const lines = Arr.map(log.entries, (entry) => entry.text);
        assert.includeMembers(lines, [
          "fetching the source",
          "#2 exporting to docker image format",
        ]);
        assert.isTrue(log.done);
        const after = yield* builds.log(admin, id, log.next);
        assert.deepStrictEqual(after.entries, []);
        const allEvents = yield* published;
        const events = TestAccess.since(before, allEvents);
        assert.include(events, `resource.changed:${id}`);
      }),
    ),
  );

  it.effect(
    "ends a build that fails, fills its disk or misses its ref as failed, and frees the node",
    () =>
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
            script: exits(
              isBuild,
              1,
              "No space left on device: the build passed its disk limit.\n",
            ),
            error: "ran out of its 20 GiB disk",
            detail: "passed its disk limit",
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
              yield* TestClock.adjust("31 minutes");
              const ended = yield* settled(operation);
              assert.strictEqual(ended.state, "failed");
              const listed = yield* builds.list(admin, project);
              assert.deepInclude(listed.value[0], { state: "failed" });
              assert.include(listed.value[0]?.error ?? "", "ran past its 30-minute limit");
              const remaining = yield* leftovers;
              assert.deepStrictEqual(remaining, CLEAN);
            }),
          hanging(started),
          undefined,
          "1 minute",
        );
      }),
  );

  it.effect(
    "kills a build whose scratch the engine sizes past its disk limit, however it hides from du",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        yield* world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const builds = yield* Builds;
              const engine = yield* Engine;
              const control = yield* FakeEngineControl;
              const project = yield* TestAccess.project(org, "web");
              const { operationId: operation } = yield* builds.create(admin, project, source);
              yield* Deferred.await(started);
              const [scratch] = yield* engine.listVolumes({ [Label.kind]: "build-scratch" });
              assert.isDefined(scratch);
              if (scratch === undefined) return;
              yield* control.setVolumeSize(scratch.name, System.DEFAULT_BUILD_SETTINGS.diskBytes);
              yield* TestClock.adjust("5 seconds");
              yield* control.setVolumeSize(
                scratch.name,
                System.DEFAULT_BUILD_SETTINGS.diskBytes + 1,
              );
              yield* TestClock.adjust("5 seconds");
              const ended = yield* settled(operation);
              assert.strictEqual(ended.state, "failed");
              const [listed] = (yield* builds.list(admin, project)).value;
              assert.strictEqual(listed?.state, "failed");
              assert.include(listed?.error ?? "", "ran out of its 20 GiB disk");
              assert.include(listed?.error ?? "", "passed its disk limit");
              const remaining = yield* leftovers;
              assert.deepStrictEqual(remaining, CLEAN);
            }),
          hanging(started),
        );
      }),
  );

  it.effect("fails a build whose scratch the engine cannot size for a minute", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const unsized: Decorate = (engine) =>
        Effect.succeed({
          ...engine,
          volumeSize: () => Effect.fail(offline("size volumes")),
        });
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            yield* TestClock.adjust("55 seconds");
            assert.strictEqual((yield* builds.list(admin, project)).value[0]?.state, "running");
            yield* TestClock.adjust("5 seconds");
            const ended = yield* settled(operation);
            assert.strictEqual(ended.state, "failed");
            const [listed] = (yield* builds.list(admin, project)).value;
            assert.strictEqual(listed?.state, "failed");
            assert.include(listed?.error ?? "", "disk use could not be measured");
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        hanging(started),
        unsized,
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
          const [row] = yield* TestAccess.select`SELECT operation_id FROM builds WHERE id = ${id}`;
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
            labels: { [Label.build]: id, [Label.operation]: opId, [Label.step]: "2" },
          });
          yield* engine.startContainer(server);
          yield* BuildObjects.stopWorkers(engine, opId);
          yield* BuildObjects.removeAll(engine, id, opId);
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
                yield* TestAccess.select`SELECT id FROM builds WHERE operation_id = ${operation}`;
              const id = Ids.BuildId.make(String(row?.[0]));
              const before = yield* published;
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
            yield* TestAccess.select`SELECT id FROM builds WHERE operation_id = ${operation}`;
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
          yield* TestAccess.select`SELECT id FROM builds WHERE operation_id = ${operation}`;
        const id = Ids.BuildId.make(String(row?.[0]));
        yield* control.reconnect;
        yield* (yield* CommitCoordinator).commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE organisations SET recipes_only = 1 WHERE id = ${org}`, {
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
          const none = yield* TestAccess.select`SELECT count(*) FROM builds`;
          assert.deepStrictEqual(none, [[0]]);
          yield* fake.setProbe({ usable: true, detail: "BuildKit starts" });
          yield* buildKit.probe;
          const { build } = yield* buildOnce(admin, project);
          assert.strictEqual(build.state, "succeeded");
        }),
      ),
  );

  it.effect("asks for a token beyond its grants, pinning the source, and builds once allowed", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const tokens = yield* Tokens;
        const project = yield* TestAccess.project(org, "web");
        const agent = yield* TestAccess.agent(admin, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const asked = yield* Effect.flip(builds.create(agent, project, source));
        assert.isTrue(isApprovalRequired(asked));
        if (!isApprovalRequired(asked)) return;
        const approval = { approval: asked.requestId };
        const none = yield* TestAccess.select`SELECT count(*) FROM builds`;
        assert.deepStrictEqual(none, [[0]]);
        yield* tokens.decide(admin, asked.requestId, "allow_once");
        const otherRef = yield* TestAccess.refusal(
          builds.create(agent, project, { ...source, ref: "evil" }, approval),
        );
        assert.strictEqual(otherRef, "Forbidden");
        const { operationId: operation } = yield* builds.create(agent, project, source, approval);
        const ended = yield* settled(operation);
        assert.strictEqual(ended.state, "done");
        const spent = yield* TestAccess.refusal(builds.create(agent, project, source, approval));
        assert.strictEqual(spent, "Forbidden");
        const listed = yield* builds.list(admin, project);
        assert.deepStrictEqual(
          Arr.map(listed.value, (build) => [build.state, build.actor]),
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
            const fetch = Arr.findFirst(bodies, ({ body }) => isFetch(body));
            assert.isTrue(Option.isSome(fetch));
            if (Option.isNone(fetch)) return;
            assert.includeMembers(
              [...fetch.value.body.Env],
              [
                "GIT_USER=robot",
                "GIT_TOKEN=hunter2",
                "ALLOCO_CREDENTIAL_URL=https://github.com/acme",
              ],
            );
            const others = Arr.filter(bodies, ({ body }) => !isFetch(body));
            assert.isFalse(Str.includes("hunter2")(canonicalJson(others)));
            const journal = yield* TestAccess.select`
                SELECT checkpoint_json FROM operation_steps
                UNION ALL SELECT input_json FROM operations
                UNION ALL SELECT coalesce(error, '') FROM builds
              `;
            const written = canonicalJson(journal);
            assert.notInclude(written, "hunter2");
            assert.include(written, "[REDACTED]");
            const log = yield* builds.log(admin, id, undefined);
            assert.notInclude(canonicalJson(log), "hunter2");
          }),
        // A careless helper prints what it was handed.
        (body) =>
          Effect.succeed(
            isFetch(body)
              ? Option.map(FakeBuildKit.succeeded(body), (outcome) => ({
                  ...outcome,
                  logs: `${Arr.join(Arr.filter(body.Env, Str.startsWith("GIT_")), "\n")}\nrobot:hunter2\n${outcome.logs}`,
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
          const GiB = 1024 ** 3;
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
          const buildKit = Arr.findLast(bodies, ({ body }) => isBuild(body));
          assert.isTrue(Option.isSome(buildKit));
          if (Option.isNone(buildKit)) return;
          assert.include(buildKit.value.body.HostConfig, { CpuQuota: 300_000, Memory: 6 * GiB });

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
            SqlClient.SqlClient.use((sql) =>
              Effect.as(
                Effect.andThen(
                  sql`
                    INSERT INTO effective_specs
                      (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
                    VALUES (${spec}, ${unit}, '', ${first.build.imageId ?? ""}, '{}', 'h', 0)
                  `,
                  sql`UPDATE units SET desired_spec_id = ${spec} WHERE id = ${unit}`,
                ),
                { result: undefined },
              ),
            ),
          );
          const later = yield* Effect.forEach(Arr.range(1, 8), () => buildOnce(admin, project), {
            concurrency: 1,
          });
          const listed = yield* builds.list(admin, project);
          const available = Arr.map(listed.value, (build) => [build.id, build.imageAvailable]);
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
            ["fetching the source", "#2 exporting to docker image format"],
          );
          assert.deepInclude(log, { done: true });
        }),
      ),
  );

  it.effect("sweeps what finished builds left, and nothing a running build still uses", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const engine = yield* Engine;
            const project = yield* TestAccess.project(org, "web");
            const { operationId: operation } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const gone = yield* built(project, "succeeded");
            const scratch = BuildObjects.scratchName(engine.installation, gone);
            yield* engine.createVolume({
              name: scratch,
              kind: "build-scratch",
              labels: { [Label.build]: gone },
            });
            // A crashed alloco's image reader, still holding the scratch: the volume cannot go
            // before it does.
            yield* engine.createContainer(
              readerSpec(engine.installation, FakeBuildKit.FAKE_BUILDER_IMAGE, {
                buildId: gone,
                scratchVolume: scratch,
              }),
            );
            const before = yield* leftovers;
            yield* builds.sweep;
            const after = yield* leftovers;
            // The running build keeps its builder and scratch; the finished one's image reader and
            // scratch go.
            assert.deepInclude(after, {
              containers: before.containers - 1,
              volumes: before.volumes - 1,
            });
            assert.deepInclude(after, { containers: 1, volumes: 1, locks: 1 });
            const [row] =
              yield* TestAccess.select`SELECT id FROM builds WHERE operation_id = ${operation}`;
            yield* builds.cancel(admin, Ids.BuildId.make(String(row?.[0])));
            yield* settled(operation);
            const remaining = yield* leftovers;
            assert.deepStrictEqual(remaining, CLEAN);
          }),
        hanging(started),
      );
    }),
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
          assert.strictEqual(failedStep(failed), "build.load");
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
      dropsFirstInspect,
    ),
  );

  it.effect("fails a build whose load the engine fails, holding nothing", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "web");
          const { operationId: operation } = yield* builds.create(admin, project, source);
          const failed = yield* settled(operation);
          assert.strictEqual(failed.state, "failed");
          assert.strictEqual(failedStep(failed), "build.load");
          const remaining = yield* leftovers;
          assert.deepStrictEqual(remaining, CLEAN);
        }),
      undefined,
      failsFirstLoad,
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
          yield* builds.sweep;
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
          assert.strictEqual(failedStep(stuck), "build.load");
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
      (engine) => Effect.flatMap(dropsFirstInspect(engine), dropsFirstRemoval),
    ),
  );

  it.effect("refuses an image its tightest image-store filesystem has no room for", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const engine = yield* Engine;
        const GiB = 1024 ** 3;
        const disk = {
          device: "/",
          blockBytes: 4096,
          availableFiles: 10_000_000,
          totalFiles: 13_000_000,
        };
        const project = yield* TestAccess.project(org, "web");
        yield* host.setProbe({
          storageHeadroom: { ...disk, availableBytes: 10 * GiB, totalBytes: 100 * GiB },
        });
        const full = yield* buildOnce(admin, project);
        assert.strictEqual(full.operation.state, "failed");
        assert.strictEqual(full.build.state, "failed");
        assert.include(full.build.error ?? "", "image store has 0.0 GiB to spare");
        yield* host.setProbe({
          storageHeadroom: { ...disk, availableBytes: 100 * GiB, totalBytes: 200 * GiB },
        });
        const never = yield* TestAccess.refusal(engine.inspectImage(imageTag(full.id)));
        assert.strictEqual(never, "EngineNotFound");
        yield* host.setStorage("/var/lib/containerd", Option.none());
        const unseen = yield* buildOnce(admin, project);
        assert.strictEqual(unseen.build.state, "failed");
        assert.include(
          unseen.build.error ?? "",
          "cannot see the image store /var/lib/containerd: see Node › Health",
        );
        yield* host.setStorage(
          "/var/lib/containerd",
          Option.some({ ...disk, availableBytes: 50 * GiB, totalBytes: 100 * GiB }),
        );
        const roomy = yield* buildOnce(admin, project);
        assert.strictEqual(roomy.build.state, "succeeded", roomy.build.error ?? "");
        const remaining = yield* leftovers;
        assert.deepStrictEqual(remaining, CLEAN);
      }),
    ),
  );

  it.effect(
    "settles a cancelled fetch whose logs hit dead-or-marked-for-removal as cancelled and cleans up",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const holdFetch: Script = (body) =>
          isFetch(body)
            ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
            : Effect.succeedNone;
        const deadLogsOnFetch: Decorate = (engine) =>
          Effect.succeed({
            ...engine,
            logs: (id, options) =>
              Stream.unwrap(
                engine.inspectContainer(id).pipe(
                  Effect.map((inspected) =>
                    inspected.labels[Label.step] === "1"
                      ? Stream.fail(
                          EngineConflict.make({
                            operation: "logs",
                            detail:
                              "can not get logs from container which is dead or marked for removal",
                          }),
                        )
                      : engine.logs(id, options),
                  ),
                ),
              ),
          });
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
        const deadLogsOnFetch: Decorate = (engine) =>
          Effect.succeed({
            ...engine,
            logs: (id, options) =>
              Stream.unwrap(
                engine.inspectContainer(id).pipe(
                  Effect.map((inspected) =>
                    inspected.labels[Label.step] === "1"
                      ? Stream.fail(
                          EngineConflict.make({
                            operation: "logs",
                            detail:
                              "can not get logs from container which is dead or marked for removal",
                          }),
                        )
                      : engine.logs(id, options),
                  ),
                ),
              ),
          });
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

        const unrelatedConflictOnFetch: Decorate = (engine) =>
          Effect.succeed({
            ...engine,
            logs: (id, options) =>
              Stream.unwrap(
                engine.inspectContainer(id).pipe(
                  Effect.map((inspected) =>
                    inspected.labels[Label.step] === "1"
                      ? Stream.fail(
                          EngineConflict.make({
                            operation: "logs",
                            detail: "configured logging driver does not support reading",
                          }),
                        )
                      : engine.logs(id, options),
                  ),
                ),
              ),
          });
        yield* world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const builds = yield* Builds;
              const project = yield* TestAccess.project(org, "web");
              const { operationId: operation } = yield* builds.create(admin, project, source);
              const failed = yield* settled(operation);
              assert.strictEqual(failed.state, "failed");
              assert.strictEqual(failedStep(failed), "build.fetch");
              assert.include(
                failed.error ?? "",
                "configured logging driver does not support reading",
              );
              const id = yield* buildOf(operation);
              const build = (yield* builds.get(admin, id)).value;
              assert.isNotNull(build.finishedAt);
              // The node ended it over a failure: failed, saying why, never "cancelled".
              assert.strictEqual(build.state, "failed");
              assert.include(
                build.error ?? "",
                "configured logging driver does not support reading",
              );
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
                  state: "created",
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
