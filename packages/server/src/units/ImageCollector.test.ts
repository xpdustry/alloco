/**
 * Pulled images nothing names any more go after a day; everything a stopped server, an
 * unfinished operation or someone else needs stays, and only alloco's own names are ever removed.
 */
import { Ids, Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { GRACE_MS, ImageCollector, imageSpaceCheck, normalizeRef } from "./ImageCollector.ts";
import * as TestLifecycle from "./TestLifecycle.ts";

const MiB = 1024 * 1024;
const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(ContainerSpec.UnitSpec));

/** `unit` runs `ref`, pinned as alloco pins it: its spec names the reference and its digest. */
const pin = Effect.fn("ImageCollectorTest.pin")(function* (unit: Ids.UnitId, ref: string) {
  const engine = yield* Engine;
  const found = yield* engine.inspectImage(ref);
  const id = yield* Ids.make("spc");
  const json = yield* Effect.orDie(
    encodeSpec({
      image: ref,
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    }),
  );
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.as(
        Effect.andThen(
          sql`
            INSERT INTO effective_spec
              (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
            VALUES (${id}, ${unit}, ${json} ->> '$.image', ${found.repoDigests[0] ?? found.id},
              ${json}, ${id}, 0)
          `,
          sql`UPDATE unit SET desired_spec_id = ${id} WHERE id = ${unit}`,
        ),
        { result: undefined },
      ),
    ),
  );
});

const retire = (unit: Ids.UnitId) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      WriteSql.use((sql) =>
        Effect.as(sql`UPDATE unit SET deleted_at = 1 WHERE id = ${unit}`, { result: undefined }),
      ),
    ),
  );

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const operationNaming = Effect.fn("ImageCollectorTest.operationNaming")(function* (ref: string) {
  const id = yield* Ids.make("op");
  const input = yield* Effect.orDie(encodeJson({ input: { image: ref } }));
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.as(
        sql`
          INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
          VALUES (${id}, 'unit.create', 'system', 'running', 'node', ${input}, 0)
        `,
        { result: undefined },
      ),
    ),
  );
});

layer(TestStore.platform, { buildPerTest: true })("image collection", (it) => {
  describe("ImageCollector", () => {
    it.effect("collects only what nothing names, after a day, and only alloco's names", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const engine = yield* Engine;
          const control = yield* FakeEngineControl;
          const collector = yield* ImageCollector;
          const project = yield* TestAccess.project(org, "images");
          const refs = {
            stopped: "games/kept:1",
            old: "games/old:1",
            shared: "games/shared:1",
            busy: "games/busy:1",
            pending: "games/next:1",
            foreign: "nginx:1",
          };
          for (const ref of Object.values(refs)) {
            yield* control.addImage(ref);
            yield* control.setImageSize(ref, 100 * MiB);
          }
          // Someone else tagged the shared image too, and runs a container from the busy one.
          const shared = yield* engine.inspectImage(refs.shared);
          yield* control.addImage("mine/shared:1", { id: shared.id });
          yield* control.plantForeignContainer("theirs", {}, { image: refs.busy });

          const stopped = yield* TestAccess.unit(project, "stopped");
          yield* pin(stopped, refs.stopped);
          for (const ref of [refs.old, refs.shared, refs.busy, refs.pending]) {
            const gone = yield* TestAccess.unit(project, `gone-${ref.split(/[/:]/u)[1]}`);
            yield* pin(gone, ref);
            yield* retire(gone);
          }
          yield* operationNaming(refs.pending);

          const first = yield* collector.collect;
          assert.deepStrictEqual(first.removed, [], "nothing goes before its day is up");
          assert.strictEqual(first.reclaimableBytes, 300 * MiB);
          const waiting = yield* collector.space;
          assert.strictEqual(imageSpaceCheck(waiting).status, "pass");

          yield* TestClock.adjust(GRACE_MS);
          const second = yield* collector.collect;
          const old = yield* Effect.flip(engine.inspectImage(refs.old));
          assert.strictEqual(old._tag, "EngineNotFound");
          assert.strictEqual(second.reclaimedBytes, 100 * MiB);
          assert.strictEqual(second.removed.length, 1);

          const left = yield* engine.listImages;
          const tags = Arr.flatMap(left, (image) => image.repoTags);
          // A stopped server starts again offline; an unfinished operation and a container keep theirs.
          for (const kept of [refs.stopped, refs.busy, refs.pending, refs.foreign]) {
            assert.include(tags, kept);
          }
          // Only alloco's tag of the shared image went; the image stays under the other one.
          assert.notInclude(tags, refs.shared);
          assert.include(tags, "mine/shared:1");
          assert.isTrue(Arr.some(left, (image) => image.id === shared.id));

          const space = yield* collector.space;
          assert.strictEqual(space.reclaimedBytes, 100 * MiB);
          assert.include(imageSpaceCheck(space).found, "100 MiB given back");
        }),
      ),
    );

    it.effect("reads references as the engine lists them", () =>
      Effect.sync(() => {
        assert.strictEqual(normalizeRef("docker.io/library/nginx"), "nginx:latest");
        assert.strictEqual(normalizeRef("docker.io/itzg/mc:java21"), "itzg/mc:java21");
        assert.strictEqual(
          normalizeRef("registry.example:5000/paper"),
          "registry.example:5000/paper:latest",
        );
        assert.strictEqual(normalizeRef("paper@sha256:abc"), "paper@sha256:abc");
      }),
    );
  });
});
