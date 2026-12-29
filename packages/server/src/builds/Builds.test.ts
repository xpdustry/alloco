import { Access, type Builds as Wire, Ids, System } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { envLines, type Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineError } from "@alloco/runtime/engine/EngineErrors.ts";
import { type EngineShape, NetworkId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl, revealed } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Organisations } from "#access/Organisations.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { AddressPool } from "#catalog/AddressPool.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { BuildDisks } from "./BuildDisks.ts";
import { BUILDER_USER, BuildKit, imageTag } from "./BuildKit.ts";
import * as BuildObjects from "./BuildObjects.ts";
import * as BuildRows from "./BuildRows.ts";
import { Builds } from "./Builds.ts";
import * as BuildSettings from "./BuildSettings.ts";
import * as FakeBuildKit from "./FakeBuildKit.ts";
import {
  type Decorate,
  REPOSITORY,
  type Rewire,
  type Script,
  settled,
  VOLUMES,
  world,
} from "./TestBuilds.ts";

const GiB = 1024 ** 3;
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const source = { repository: REPOSITORY, ref: "main" };
const { isBuildKit } = FakeBuildKit;
const isFetch = (body: Resolved) => Option.isSome(FakeBuildKit.buildOf(body)) && !isBuildKit(body);

/** An integration of `org` as the catalog stores one, `secret` sealed. */
const integration = Effect.fn("integration")(function* (
  org: Ids.OrgId,
  kind: "git" | "cloudflare" | "registry",
  address: string,
  secret?: string,
) {
  const id = yield* Ids.make("int");
  const secrets = yield* Secrets;
  yield* TestStore.write(
    Effect.gen(function* () {
      const sql = yield* WriteSql;
      const sealed =
        secret === undefined
          ? null
          : yield* secrets.createVersion({
              scope: `org:${org}`,
              keyName: "token",
              plaintext: Redacted.make(secret),
            });
      yield* sql`
        INSERT INTO integration (id, organisation_id, name, kind, address, username,
          credential_secret_version_id, created_at, updated_at)
        VALUES (${id}, ${org}, ${id}, ${kind}, ${address}, ${kind === "registry" ? "robot" : null},
          ${sealed}, 0, 0)
      `;
    }),
  );
  return id;
});

const saveSettings = (settings: System.BuildSettings, revision: number) =>
  TestStore.write(BuildSettings.write({ ...settings, revision }, 0));

/** Starts a build and waits for its operation to settle: the build as it ended. */
const buildOnce = Effect.fn("buildOnce")(function* (
  principal: Principal,
  project: Ids.ProjectId,
  from: Wire.BuildCreate = source,
) {
  const builds = yield* Builds;
  const { operationId, buildId: id } = yield* builds.create(principal, project, from);
  const operation = yield* settled(operationId);
  return { id, operation, build: (yield* builds.get(principal, id)).value };
});

const textOf = Effect.fn("textOf")(function* (principal: Principal, build: Ids.BuildId) {
  const log = yield* (yield* Builds).log(principal, build);
  return Arr.map(log.entries, ({ text }) => text);
});

/** Nothing of a build stays behind: no lock, container, scratch or pipe. */
const assertClean = Effect.gen(function* () {
  const engine = yield* Engine;
  const host = yield* Host;
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
  assert.deepStrictEqual(locks, []);
  const containers = yield* engine.listContainers({ [Label.kind]: "builder" });
  assert.deepStrictEqual(containers, []);
  for (const dir of ["scratch", "pipes"]) {
    const listed = yield* host.listDir(`${VOLUMES}/.builds`, dir, { limit: 1 });
    assert.isTrue(listed._tag !== "listed" || listed.entries.length === 0, dir);
  }
});

const createdFor = (pick: (body: Resolved) => boolean) =>
  FakeEngineControl.use((control) =>
    Effect.map(
      control.created,
      Arr.filter(({ resolved }) => pick(resolved)),
    ),
  );
const envFor = (pick: (body: Resolved) => boolean) =>
  Effect.map(createdFor(pick), (found) =>
    Arr.map(found, ({ resolved }) => [...envLines(resolved.process)]),
  );

const exits =
  (pick: (body: Resolved) => boolean, exitCode: number, logs: string): Script =>
  (body) =>
    Effect.succeed(pick(body) ? Option.some({ exitCode, logs }) : Option.none());

/** Workers that print `logs` before what they would print, and succeed. */
const printing =
  (pick: (body: Resolved) => boolean, logs: (body: Resolved) => string): Script =>
  (body) =>
    Effect.succeed(
      pick(body)
        ? Option.map(FakeBuildKit.succeeded(body), (ran) => ({
            ...ran,
            logs: `${logs(body)}\n${ran.logs}`,
          }))
        : Option.none(),
    );

/** The first builder says it started, then runs until something stops it. */
const hanging = (started: Deferred.Deferred<void>): Script => {
  let isFirst = true;
  return (body) => {
    if (!isBuildKit(body) || !isFirst) return Effect.succeedNone;
    isFirst = false;
    return Effect.andThen(Deferred.succeed(started, undefined), Effect.never);
  };
};

/** An engine that answers a build's image with `load`. */
const loading =
  (load: (engine: EngineShape) => EngineShape["loadImage"]): Decorate =>
  (engine) =>
    Effect.succeed({ ...engine, loadImage: load(engine) });

/** Alloco stops in the build step, at its first write once `due`, and starts again. */
const restarted =
  (due: "building" | "arriving" | "settled"): Rewire =>
  (steps) => {
    const build = steps["build.buildkit"];
    if (build === undefined) return steps;
    const stop = Effect.die("alloco stopped");
    let writes = 0;
    return {
      ...steps,
      "build.buildkit": {
        ...build,
        run: (context, state) => {
          const run = build.run(
            due === "building" ? { ...context, runWorker: () => stop } : context,
            {
              ...state,
              commit: (body) =>
                Effect.tap(state.commit(body), () => {
                  writes += 1;
                  return due === "arriving" && writes === 2 ? stop : Effect.void;
                }),
            },
          );
          return run.pipe(
            Effect.catchDefect(() => Effect.void),
            Effect.andThen(build.run(context, state)),
          );
        },
      },
    };
  };

const cacheOf = (project: Ids.ProjectId) => BuildDisks.useSync((disks) => disks.cacheOf(project));

layer(TestStore.platform, { buildPerTest: true })("builds/Builds", (it) => {
  it.effect("fetches, builds and loads an image, and leaves nothing else", () =>
    world(({ admin, org, published }) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const project = yield* TestAccess.project(org, "web");
        const before = yield* published;
        const { id, operation, build } = yield* buildOnce(admin, project, {
          ...source,
          context: "./apps//web/",
          dockerfile: "docker/Dockerfile",
        });
        assert.strictEqual(operation.state, "done");
        const image = yield* engine.inspectImage(imageTag(id));
        assert.deepInclude(build, {
          state: "succeeded",
          commit: FakeBuildKit.fakeCommit(id),
          imageId: image.id,
          imageBytes: FakeBuildKit.fakeImage(id).length,
          imageAvailable: true,
          error: null,
        });
        yield* assertClean;
        const wanted = ["ALLOCO_CONTEXT=apps/web", "ALLOCO_DOCKERFILE=docker/Dockerfile"];
        const [fetch = []] = yield* envFor(isFetch);
        const [builder = []] = yield* envFor(isBuildKit);
        assert.includeMembers(fetch, [...wanted, "ALLOCO_REF=main"]);
        assert.includeMembers(builder, wanted);
        const lines = yield* textOf(admin, id);
        assert.includeMembers(lines, ["fetching the source", "#2 exporting to oci image format"]);
        const after = yield* published;
        assert.include(TestAccess.since(before, after), `resource.changed:${id}`);
      }),
    ),
  );

  it.effect("ends a build that cannot go on as failed, saying why, and frees the node", () =>
    Effect.forEach(
      [
        {
          says: ["could not be fetched", "> fatal: no such ref"],
          script: exits(isFetch, 128, "fatal: no such ref\n"),
        },
        {
          says: ["The checkout ran out of its 20 GiB disk, which holds at most 1,310,720 files."],
          script: exits(isFetch, 128, "fatal: write error: Disk quota exceeded\n"),
        },
        { says: ["The build failed.", "> exit 2"], script: exits(isBuildKit, 1, "exit 2\n") },
        {
          says: ["The build ran out of its 20 GiB disk, which holds at most 1,310,720 files."],
          script: exits(
            isBuildKit,
            1,
            `dd: No space left on device\n${"noise\n".repeat(20)}exit 1\n`,
          ),
          isCold: true,
        },
        {
          says: ["The engine could not load the built image."],
          decorate: loading(
            () => (_ref, archive) =>
              Effect.andThen(
                Stream.runHead(archive),
                EngineError.make({ operation: "load image", detail: "/host/path" }),
              ),
          ),
        },
      ] satisfies ReadonlyArray<{
        readonly says: ReadonlyArray<string>;
        readonly script?: Script;
        readonly decorate?: Decorate;
        readonly isCold?: boolean;
      }>,
      (given: {
        readonly says: ReadonlyArray<string>;
        readonly script?: Script;
        readonly decorate?: Decorate;
        readonly isCold?: boolean;
      }) =>
        world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const host = yield* FakeHostControl;
              const project = yield* TestAccess.project(org, "web");
              yield* (yield* BuildDisks).prepareCache(project, 20 * GiB);
              const { id, operation, build } = yield* buildOnce(admin, project);
              assert.strictEqual(operation.state, "failed");
              assert.deepInclude(build, { state: "failed", imageAvailable: false });
              for (const said of given.says) assert.include(build.error ?? "", said);
              assert.strictEqual(operation.error, build.error);
              assert.notInclude(build.error ?? "", "/host/path");
              yield* assertClean;
              const image = yield* TestAccess.refusal((yield* Engine).inspectImage(imageTag(id)));
              assert.strictEqual(image, "EngineNotFound");
              const cache = yield* Effect.flatMap(cacheOf(project), host.entry);
              assert.strictEqual(cache === undefined, given.isCold === true, "a full cache goes");
            }),
          given.script,
          given.decorate,
        ),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect("stops a builder whose image outgrows the build's disk", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const disks = yield* BuildDisks;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const large = Object.defineProperty(new Uint8Array(1), "length", { value: 21 * GiB });
            yield* (yield* FakeHostControl).feedPipe(`${disks.pipeOf(buildId)}/image`, large);
            const ended = yield* settled(operationId);
            assert.include(ended.error ?? "", "image is larger than the build's 20 GiB disk.");
            yield* assertClean;
          }),
        hanging(started),
      );
    }),
  );

  it.effect("ends a build past its time limit as failed", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            yield* TestClock.adjust("31 minutes");
            assert.strictEqual((yield* settled(operationId)).state, "failed");
            const { error } = (yield* builds.get(admin, buildId)).value;
            assert.include(error ?? "", "The build ran past its time limit.");
            yield* assertClean;
          }),
        hanging(started),
      );
    }),
  );

  it.effect.each([
    { ends: "a cancel", left: 11, isKept: false },
    { ends: "a cancel", left: 9, isKept: true },
    { ends: "a timeout", left: 11, isKept: false },
  ])("$ends that leaves $left of 20 GiB in the cache keeps it: $isKept", ({ ends, left, isKept }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const cache = yield* cacheOf(project);
            yield* host.setUsage(cache, { bytesUsed: left * GiB, inodesUsed: 9 });
            if (ends === "a cancel") yield* builds.cancel(admin, buildId);
            yield* TestClock.adjust(ends === "a cancel" ? "1 second" : "31 minutes");
            yield* settled(operationId);
            assert.strictEqual((yield* host.entry(cache)) !== undefined, isKept);
          }),
        hanging(started),
      );
    }),
  );

  it.effect("runs one build at a time, and a cancel ends it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org, published }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const busy = yield* Effect.flip(builds.create(admin, project, source));
            assert.deepInclude(busy, { _tag: "Conflict", code: "build_busy" });
            const waiting = yield* Effect.flip(builds.clearCache(admin));
            assert.deepInclude(waiting, { _tag: "Conflict", code: "build_busy" });
            const before = yield* published;
            assert.include(TestAccess.since([], before), `resource.changed:${buildId}`);

            yield* builds.cancel(admin, buildId);
            yield* TestClock.adjust("1 second");
            assert.strictEqual((yield* settled(operationId)).state, "cancelled");
            const { value } = yield* builds.get(admin, buildId);
            assert.deepInclude(value, { state: "cancelled", imageAvailable: false });
            const after = yield* published;
            assert.include(TestAccess.since(before, after), `resource.changed:${buildId}`);
            const again = yield* builds.cancel(admin, buildId);
            assert.strictEqual(again.state, "cancelled");
            yield* assertClean;

            const cache = yield* cacheOf(project);
            const clearing = yield* builds.clearCache(admin);
            assert.strictEqual((yield* settled(clearing)).state, "done");
            const gone = yield* host.entry(cache);
            assert.isUndefined(gone);
            assert.strictEqual((yield* buildOnce(admin, project)).build.state, "succeeded");
          }),
        hanging(started),
      );
    }),
  );

  it.effect("never takes a server for a build's worker, whatever its labels say", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const engine = yield* Engine;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(started);
            const [builder] = yield* engine.listContainers({ [Label.kind]: "builder" });
            assert.strictEqual(builder?.labels[Label.operation], operationId);
            const server = yield* engine.createContainer({
              name: "alloco.test.spoofing-server",
              kind: "server",
              image: builder?.image ?? "",
              user: BUILDER_USER,
              capAdd: [],
              cmd: ["serve"],
              resources: { cpuMillis: 500, memoryBytes: GiB, pidsLimit: 64 },
              network: { mode: "none" },
              labels: {
                [Label.operation]: operationId,
                [Label.step]: builder?.labels[Label.step] ?? "",
              },
            });
            yield* engine.startContainer(server);
            yield* builds.cancel(admin, buildId);
            yield* TestClock.adjust("1 second");
            assert.strictEqual((yield* settled(operationId)).state, "cancelled");
            yield* assertClean;
            const { state } = yield* engine.inspectContainer(server);
            assert.strictEqual(state.status, "running");
          }),
        hanging(started),
      );
    }),
  );

  it.effect("cancels a build whose image is still loading, and drops an image tagged late", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<Effect.Effect<void>>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const engine = yield* Engine;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            const tagLate = yield* Deferred.await(entered);
            yield* builds.cancel(admin, buildId);
            yield* TestClock.adjust("1 second");
            assert.strictEqual((yield* settled(operationId)).state, "cancelled");
            yield* assertClean;
            yield* tagLate;
            yield* engine.inspectImage(imageTag(buildId));
            const readDb = yield* ReadDb;
            const disks = yield* BuildDisks;
            yield* BuildObjects.sweep(engine, readDb, disks);
            const image = yield* TestAccess.refusal(engine.inspectImage(imageTag(buildId)));
            assert.strictEqual(image, "EngineNotFound");
          }),
        undefined,
        loading(
          (engine) => (ref, archive) =>
            Effect.gen(function* () {
              const bytes = yield* Stream.runCollect(archive);
              const tagLate = engine.loadImage(ref, Stream.fromIterable(bytes));
              yield* Deferred.succeed(entered, Effect.ignore(tagLate));
              return yield* Effect.never;
            }),
        ),
      );
    }),
  );

  it.effect("cancels a build whose image was loaded just before the cancel", () =>
    Effect.gen(function* () {
      const loaded = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const builds = yield* Builds;
            const project = yield* TestAccess.project(org, "web");
            const { operationId, buildId } = yield* builds.create(admin, project, source);
            yield* Deferred.await(loaded);
            yield* builds.cancel(admin, buildId);
            yield* Deferred.succeed(cancelled, undefined);
            yield* settled(operationId);
            const { value } = yield* builds.get(admin, buildId);
            assert.deepInclude(value, { state: "cancelled", imageAvailable: false });
            yield* assertClean;
            const image = yield* TestAccess.refusal(
              (yield* Engine).inspectImage(imageTag(buildId)),
            );
            assert.strictEqual(image, "EngineNotFound");
          }),
        undefined,
        loading(
          (engine) => (ref, archive) =>
            engine
              .loadImage(ref, archive)
              .pipe(
                Effect.tap(() =>
                  Effect.andThen(Deferred.succeed(loaded, undefined), Deferred.await(cancelled)),
                ),
              ),
        ),
      );
    }),
  );

  it.effect(
    "holds a build it cannot clean up after until a cancel, which later rights can stop",
    () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const control = yield* FakeEngineControl;
          const project = yield* TestAccess.project(org, "web");
          const stuck = Effect.gen(function* () {
            yield* (yield* BuildKit).probe;
            yield* control.disconnect;
            const accepted = yield* builds.create(admin, project, source);
            assert.strictEqual((yield* settled(accepted.operationId)).state, "needs_attention");
            yield* control.reconnect;
            return accepted;
          });
          const first = yield* stuck;
          const { value: held } = yield* builds.get(admin, first.buildId);
          assert.strictEqual(held.state, "needs_attention");
          // An organisation that has turned to recipes only starts no build, and still ends one.
          const recipesOnly = (on: number) =>
            TestStore.write(
              WriteSql.use(
                (sql) => sql`UPDATE organisation SET recipes_only = ${on} WHERE id = ${org}`,
              ),
            );
          yield* recipesOnly(1);
          const refused = yield* TestAccess.refusal(builds.create(admin, project, source));
          assert.strictEqual(refused, "Forbidden");
          yield* builds.cancel(admin, first.buildId);
          yield* settled(first.operationId);
          const { value } = yield* builds.get(admin, first.buildId);
          assert.strictEqual(value.state, "cancelled");
          assert.isTrue((yield* builds.log(admin, first.buildId)).done);
          yield* assertClean;
          yield* recipesOnly(0);

          const second = yield* stuck;
          yield* TestStore.write(
            WriteSql.use(
              (sql) => sql`
              UPDATE operation SET input_json = json_insert(input_json, '$.requiredChecks[#]',
                json('{"action":"node.settings.update","targets":{}}'))
              WHERE id = ${second.operationId}
            `,
            ),
          );
          const denied = yield* TestAccess.refusal(builds.cancel(admin, second.buildId));
          assert.strictEqual(denied, "NotFound");
          const row = yield* (yield* ReadDb).read(BuildRows.rowOf(second.buildId));
          assert.isNull(row.cancelRequestedAt, "the refusal rolled the cancel back");
        }),
      ),
  );

  it.effect("takes a build over after a restart, unless its image had begun to arrive", () =>
    Effect.gen(function* () {
      const ended = (due: "building" | "arriving" | "settled") =>
        world(
          ({ admin, org }) =>
            Effect.gen(function* () {
              const project = yield* TestAccess.project(org, "web");
              const { build } = yield* buildOnce(admin, project);
              yield* assertClean;
              return build;
            }),
          undefined,
          undefined,
          restarted(due),
        );
      for (const due of ["building", "settled"] as const) {
        const kept = yield* ended(due);
        assert.deepInclude(kept, { state: "succeeded", imageAvailable: true, error: null }, due);
      }
      const lost = yield* ended("arriving");
      assert.deepInclude(lost, {
        state: "failed",
        error: "Alloco restarted while the image arrived. Run the build again.",
      });
    }),
  );

  it.effect("pages a log to its end, starting over for a caller from another epoch", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "logs");
          const { id } = yield* buildOnce(admin, project);
          const first = yield* builds.log(admin, id);
          assert.deepInclude(first, { done: false, reset: false, next: 1000 });
          const second = yield* builds.log(admin, id, first.next, first.epoch);
          const last = yield* builds.log(admin, id, second.next, first.epoch);
          assert.deepInclude(last, { done: true, reset: false });
          const lines = [...first.entries, ...second.entries, ...last.entries];
          assert.lengthOf(
            Arr.filter(lines, ({ text }) => text.startsWith("line ")),
            2005,
          );
          const stale = yield* builds.log(admin, id, 1, "live-before-restart");
          assert.deepInclude(stale, { reset: true, epoch: first.epoch });
          assert.strictEqual(stale.entries[0]?.seq, 1);
        }),
      printing(isBuildKit, () =>
        Arr.join(
          Arr.makeBy(2005, (n) => `line ${n}`),
          "\n",
        ),
      ),
    ),
  );

  it.effect("checks a build's source canonically, storing the URL the fetch reaches", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "web");
        const git = yield* integration(org, "git", "https://github.com/acme");
        const dns = yield* integration(org, "cloudflare", "example.com");
        const other = yield* (yield* Organisations).create(admin, {
          name: "beta",
          budget: TestAccess.BUDGET,
        });
        const foreign = yield* integration(other.id, "git", "https://github.com/acme");
        const refused = yield* Effect.forEach(
          [
            { repository: "https://github.com/acme-evil/app", integrationId: git },
            { repository: "https://github.com/acme/../other/app", integrationId: git },
            { repository: "https://github.com/acme/%2E%2e/other/app", integrationId: git },
            { repository: "https://github.com/acme/app%2F..%2F..%2Fother", integrationId: git },
            { repository: "https://github.com:8443/acme/app", integrationId: git },
            { repository: "https://10.0.0.1/acme/app" },
            { repository: REPOSITORY, integrationId: dns },
            { repository: REPOSITORY, integrationId: foreign },
          ],
          (from) => TestAccess.refusal(builds.create(admin, project, { ...from, ref: "main" })),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(Arr.dedupe(refused), ["Invalid"]);
        const { build } = yield* buildOnce(admin, project, {
          repository: "https://GitHub.com:443/acme/app/",
          ref: "main",
          integrationId: git,
        });
        assert.deepInclude(build, { repository: REPOSITORY, state: "succeeded" });
      }),
    ),
  );

  it.effect("seals and masks secret arguments, and repeats them for the same project alone", () => {
    const secret = "npm_s3cr3t-token";
    return world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const builds = yield* Builds;
          const project = yield* TestAccess.project(org, "args");
          const first = yield* buildOnce(admin, project, {
            ...source,
            args: {
              VERSION: { value: "1.0" },
              NPM_TOKEN: { value: secret, secret: true },
              PIN: { value: "1234", secret: true },
            },
          });
          assert.deepStrictEqual(first.build.args, {
            NPM_TOKEN: { value: null, secret: true },
            PIN: { value: null, secret: true },
            VERSION: { value: "1.0", secret: false },
          });
          const lines = yield* textOf(admin, first.id);
          assert.include(lines, "token is [alloco_secret]");
          assert.isTrue(
            Arr.some(lines, (line) => /^Not masked in this output.*: PIN$/u.test(line)),
          );
          const stored = yield* TestAccess.select`
            SELECT checkpoint_json FROM operation_step
            UNION ALL SELECT input_json FROM operation UNION ALL SELECT value FROM build_arg
          `;
          assert.notInclude(canonicalJson([stored, lines]), secret);
          const [builder] = yield* createdFor(isBuildKit);
          const flags = builder?.resolved.process.cmd ?? [];
          assert.includeMembers(
            [...flags],
            ["build-arg:VERSION=1.0", "id=NPM_TOKEN,env=ALLOCO_SECRET_NPM_TOKEN"],
          );
          assert.notInclude(Arr.join(flags, " "), secret);

          const again = yield* buildOnce(admin, project, {
            ...source,
            argsFrom: first.id,
            args: { VERSION: null, PIN: null, EXTRA: { value: "x" } },
          });
          assert.deepStrictEqual(again.build.args, {
            EXTRA: { value: "x", secret: false },
            NPM_TOKEN: { value: null, secret: true },
          });
          const env = yield* envFor(isBuildKit);
          assert.lengthOf(env, 2);
          for (const each of env) assert.include(each, `ALLOCO_SECRET_NPM_TOKEN=${secret}`);

          const elsewhere = yield* TestAccess.project(org, "elsewhere");
          const crowded = Object.fromEntries(Arr.makeBy(32, (n) => [`A${n}`, { value: "x" }]));
          const repeated = { ...source, argsFrom: first.id };
          const foreign = yield* Effect.flip(builds.create(admin, elsewhere, repeated));
          assert.include(foreign, { _tag: "Invalid", code: "invalid_build_args" });
          const tooMany = yield* Effect.flip(
            builds.create(admin, project, { ...repeated, args: crowded }),
          );
          assert.include(tooMany, { _tag: "Invalid", code: "invalid_build_args" });
        }),
      printing(isBuildKit, () => `token is ${secret}`),
    );
  });

  it.effect("leaves a build's masked output for log shippers, from its first line to its end", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const engineDir = yield* fs.makeTempDirectoryScoped();
      const secret = "npm_s3cr3t-token";
      yield* world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const project = yield* TestAccess.project(org, "web");
            const { id } = yield* buildOnce(admin, project, {
              ...source,
              args: { NPM_TOKEN: { value: secret, secret: true } },
            });
            const [names] = yield* TestAccess.select`
              SELECT o.name, p.name FROM project p JOIN organisation o ON o.id = p.organisation_id
              WHERE p.id = ${project}
            `;
            const [organisation, named] = Arr.map(names ?? [], String);
            const target = yield* fs.readFileString(`${engineDir}/log-targets/${id}.json`);
            const decoded = yield* decodeJson(target);
            assert.deepStrictEqual(decoded, [
              {
                targets: [id],
                labels: {
                  __path__: `${engineDir}/logs/${id}/*.log`,
                  service_name: `${organisation}/${named}/build`,
                  kind: "build",
                  organisation,
                  project: named,
                  server: "build",
                },
              },
            ]);
            const log = yield* fs.readFileString(`${engineDir}/logs/${id}/output.log`);
            assert.match(log, /^\S+Z stdout F Build \S+ of \S+ at main\n/u);
            assert.include(log, " stdout F token is [alloco_secret]\n");
            assert.notInclude(log, secret);
            assert.match(log, /Z stdout F Build \S+ failed: The build failed\.\n$/u);
          }),
        exits(isBuildKit, 1, `token is ${secret}\n`),
        undefined,
        undefined,
        engineDir,
      );
    }),
  );

  it.effect("hands Git its token and BuildKit the registries', and shows neither", () =>
    world(
      ({ admin, org }) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "web");
          const git = yield* integration(org, "git", "https://github.com/acme", "robot:hunter2");
          yield* integration(org, "registry", "registry.example.test", "registry-pass-0123");
          const { id, build } = yield* buildOnce(admin, project, {
            ...source,
            integrationId: git,
          });
          assert.strictEqual(build.state, "succeeded");
          const [fetch = []] = yield* envFor(isFetch);
          const [builder = []] = yield* envFor(isBuildKit);
          assert.includeMembers(fetch, [
            "GIT_USER=robot",
            "GIT_TOKEN=hunter2",
            "ALLOCO_CREDENTIAL_URL=https://github.com/acme",
          ]);
          const auth = btoa("robot:registry-pass-0123");
          assert.include(
            builder,
            `ALLOCO_DOCKER_AUTH={"auths":{"registry.example.test":{"auth":"${auth}"}}}`,
          );
          const others = yield* createdFor((body) => !isFetch(body));
          assert.notInclude(canonicalJson(Arr.map(others, revealed)), "hunter2");
          const written = canonicalJson([
            yield* textOf(admin, id),
            yield* TestAccess.select`
              SELECT checkpoint_json FROM operation_step UNION ALL SELECT input_json FROM operation
            `,
          ]);
          assert.include(written, "[alloco_secret]");
          for (const shown of ["hunter2", "registry-pass-0123", auth]) {
            assert.notInclude(written, shown);
          }
        }),
      // A careless program prints what it was handed.
      printing(
        () => true,
        (body) => Arr.join(envLines(body.process), "\n"),
      ),
    ),
  );

  it.effect("runs each build at the node's limits then, within its organisation's budget", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const project = yield* TestAccess.project(org, "web");
        const limits = {
          cpuMillis: 3000,
          memoryBytes: 6 * GiB,
          diskBytes: 10 * GiB,
          timeoutMinutes: 5,
        };
        yield* saveSettings(limits, 1);
        assert.strictEqual((yield* buildOnce(admin, project)).build.state, "succeeded");
        const [builder] = yield* createdFor(isBuildKit);
        assert.include(builder?.resolved.limits, {
          cpuQuotaMicros: 300_000,
          memoryBytes: 6 * GiB,
        });
        const cache = yield* cacheOf(project);
        const quota = yield* (yield* FakeHostControl).quotaOf(cache);
        assert.strictEqual(quota?.bytesCap, 10 * GiB);

        yield* saveSettings({ ...limits, memoryBytes: 64 * GiB }, 2);
        const over = yield* buildOnce(admin, project);
        assert.strictEqual(over.build.state, "failed");
        assert.include(over.build.error ?? "", "of memory left, and a build takes 64 GiB");
      }),
    ),
  );

  it.effect("keeps the images servers run and the five newest, and an old build's log", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const engine = yield* Engine;
        const project = yield* TestAccess.project(org, "web");
        const first = yield* buildOnce(admin, project);
        const unit = yield* TestAccess.unit(project, "app");
        const spec = yield* Ids.make("spc");
        yield* TestStore.write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`
                INSERT INTO effective_spec
                  (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
                VALUES (${spec}, ${unit}, '', ${first.build.imageId}, '{}', 'h', 0)
              `,
              sql`UPDATE unit SET desired_spec_id = ${spec} WHERE id = ${unit}`,
            ),
          ),
        );
        // A millisecond apart, so their order is their time, never their IDs'.
        const later = yield* Effect.forEach(
          Arr.range(1, 8),
          () => Effect.andThen(TestClock.adjust(1), buildOnce(admin, project)),
          { concurrency: 1 },
        );
        const ids = Arr.map(later, ({ id }) => id);
        const { value } = yield* builds.list(admin, project, { limit: 50, deployable: true });
        const kept = Arr.reverse([first.id, ...ids.slice(-BuildRows.KEEP_PER_PROJECT)]);
        assert.deepStrictEqual(
          Arr.map(value.builds, ({ id }) => id),
          kept,
        );
        const tags = yield* engine.listImageTags("alloco.local/build");
        assert.sameMembers([...tags], Arr.map(kept, imageTag));
        // Eight builds since: its lines left this process's memory, its journal keeps the tail.
        const log = yield* builds.log(admin, first.id);
        assert.deepInclude(log, { done: true, epoch: "journal" });
        assert.include(
          Arr.map(log.entries, ({ text }) => text),
          "fetching the source",
        );
      }),
    ),
  );

  it.effect("says a build lost its image from a complete image list alone", () =>
    world(({ admin, org, published }) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const readDb = yield* ReadDb;
        const commits = yield* CommitCoordinator;
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "web");
        const lost = yield* buildOnce(admin, project);
        const kept = yield* buildOnce(admin, project);
        yield* engine.removeImage(imageTag(lost.id));
        const markLost = (listImages = engine.listImages) =>
          BuildObjects.markLostImages({ ...engine, listImages }, readDb, commits);
        const offered = Effect.map(
          builds.list(admin, project, { limit: 50, deployable: true }),
          ({ value }) => Arr.map(value.builds, ({ id }) => id),
        );
        const broken = EngineError.make({ operation: "list images", detail: "fixture" });
        yield* Effect.flip(markLost(Effect.fail(broken)));
        yield* markLost(Effect.succeed([]));
        const short = Effect.map(engine.listImages, (images) =>
          Arr.filter(images, ({ id }) => id !== kept.build.imageId && id !== lost.build.imageId),
        );
        const unsure = { ...engine, listImages: short, inspectImage: () => Effect.fail(broken) };
        yield* BuildObjects.markLostImages(unsure, readDb, commits);
        const untouched = yield* offered;
        assert.sameMembers(untouched, [kept.id, lost.id]);
        const before = yield* published;
        yield* markLost(short);
        const left = yield* offered;
        assert.deepStrictEqual(left, [kept.id], "the engine still has the image its list misses");
        yield* BuildObjects.sweepImages(engine, readDb);
        yield* engine.inspectImage(imageTag(kept.id));
        const after = yield* published;
        assert.deepStrictEqual(TestAccess.since(before, after), [`resource.changed:${lost.id}`]);
      }),
    ),
  );

  it.effect("refuses a build on a node whose builder probe failed, until it passes", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const buildKit = yield* BuildKit;
        const fake = yield* FakeBuildKit.FakeBuildKitControl;
        const project = yield* TestAccess.project(org, "web");
        const detail = "no user namespaces here";
        yield* fake.setProbe({ usable: false, detail });
        yield* buildKit.probe;
        const refused = yield* Effect.flip(builds.create(admin, project, source));
        assert.include(refused, { _tag: "Conflict", code: "builds_disabled", detail });
        yield* fake.setProbe({ usable: true, detail: "BuildKit starts" });
        yield* buildKit.probe;
        assert.strictEqual((yield* buildOnce(admin, project)).build.state, "succeeded");
      }),
    ),
  );

  it.effect("refuses a token beyond its grants, offering to extend it, and builds within", () =>
    world(({ admin, org }) =>
      Effect.gen(function* () {
        const builds = yield* Builds;
        const project = yield* TestAccess.project(org, "web");
        const scope = Access.projectScope(project);
        const viewing = yield* TestAccess.agent(admin, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const refused = yield* Effect.flip(builds.create(viewing, project, source));
        if (refused._tag !== "Forbidden") return assert.fail(`refused with ${refused._tag}`);
        assert.deepStrictEqual(refused.missing, [
          { kind: "permission", permission: "servers.custom", scope },
        ]);
        assert.isNotNull(refused.extendUrl, "its owner holds what it lacks");
        const agent = yield* TestAccess.agent(admin, [{ scope, permission: "servers.custom" }]);
        const { operationId, buildId } = yield* builds.create(agent, project, source);
        assert.strictEqual((yield* settled(operationId)).state, "done");
        const { value } = yield* builds.get(admin, buildId);
        assert.strictEqual(value.actor, `token:${agent.kind === "token" ? agent.id : ""}`);
      }),
    ),
  );

  it.effect("moves the builds network with the node's address pool", () =>
    world(() =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const subnetsIn = Effect.fn("subnetsIn")(function* (b: number) {
          const name = yield* BuildObjects.ensureNetwork(engine).pipe(
            Effect.provideService(AddressPool, { a: 10, b }),
          );
          const { subnets } = yield* engine.inspectNetwork(NetworkId.make(name));
          return subnets;
        });
        const before = yield* subnetsIn(60);
        const after = yield* subnetsIn(61);
        assert.deepStrictEqual([before, after], [["10.60.255.0/24"], ["10.61.255.0/24"]]);
      }),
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
        const builders = yield* createdFor((body) => isFetch(body) || isBuildKit(body));
        assert.deepStrictEqual(builders, [], "nothing joined the foreign network");
      }),
    ),
  );
});
