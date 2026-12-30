import { Catalog, type Ids, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import { as, jsonText, answerText, bodyAs } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { fetchVolume } from "@alloco/server/storage/VolumeRows.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { created, type Node, unitNamed, onNode, status } from "#TestNode.ts";

/** An image like a real non-root one: `USER appuser`, its account in its own user database. */
const NAMED = "ghcr.io/acme/named:1";
const PASSWD = "root:x:0:0:root:/root:/bin/sh\nappuser:x:1001:1001::/app:/sbin/nologin\n";
const GROUP = "root:x:0:\nappgroup:x:1001:\nstaff:x:2000:appuser\n";

const withImage = Effect.fn("withImage")(function* (ref: string, user: string, passwd = PASSWD) {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(ref, { user });
  yield* control.setImageFile(ref, "/etc/passwd", passwd);
  yield* control.setImageFile(ref, "/etc/group", GROUP);
});

/** What a volume's preparation recorded so far. */
const preparationOf = (volume: Ids.VolumeId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    Effect.map(readDb.read(fetchVolume(volume)), (found) => found.allocation?.preparation),
  );

/** A volume made over `/api` without an owner: the first server to mount it makes it its own. */
const unownedVolume = (node: Node, name: string) =>
  node.send
    .post(`/api/projects/${node.project.id}/volumes`, node.cookie, {
      name,
      capBytes: 64 * 1024 * 1024,
    })
    .pipe(bodyAs(Runtime.Volume));

const volumeOf = (node: Node, id: Ids.VolumeId) =>
  node.send.get(`/api/volumes/${id}`, node.cookie).pipe(
    bodyAs(Runtime.VolumeSnapshot),
    Effect.map((snapshot) => snapshot.volume),
  );

const app = (
  name: string,
  image: string,
  mounts: ReadonlyArray<{ readonly volumeId: Ids.VolumeId; readonly target: string }> = [],
  user?: { readonly uid: number; readonly gid: number },
) => ({
  name,
  kind: "app",
  process: { image, ...(user === undefined ? {} : { user }) },
  mounts,
});

/** The user an app's recorded process runs as. */
const userOf = (node: Node, name: string) =>
  Effect.map(unitNamed(node, name), (unit) =>
    Option.getOrUndefined(Option.map(unit, (found) => found.config?.process?.runsAs)),
  );

/** Answers why `operationId`, read back over HTTP, failed. */
const failure = Effect.fn("failure")(function* (node: Node, operationId: Ids.OperationId) {
  const read = yield* node.send.get(`/api/operations/${operationId}`, node.cookie);
  const { operation } = yield* as(Runtime.OperationSnapshot)(read.json);
  assert.strictEqual(operation.state, "failed");
  return operation.error ?? "";
});

/** Creates a server directly whose operation must fail, and answers why. */
const failedCreate = Effect.fn("failedCreate")(function* (node: Node, json: unknown) {
  const ended = yield* createdDirectly(node, json);
  return yield* failure(node, ended.id);
});

/** Creates a server directly and answers its operation once it ended. */
const createdDirectly = Effect.fn("createdDirectly")(function* (node: Node, json: unknown) {
  const sent = yield* node.send.post(`/api/projects/${node.project.id}/units`, node.cookie, json);
  yield* status(sent, 201);
  const { operationId } = yield* as(Catalog.UnitChange)(sent.json);
  const started = yield* Effect.fromNullishOr(operationId);
  return yield* (yield* OperationRunner).awaitOperation(started);
});

/** Every helper or worker command run so far, in order. */
const helperCommands = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.map(
      Arr.filter(created, ({ resolved }) => resolved.labels[Label.kind] === "helper"),
      ({ resolved }) => resolved.process.cmd ?? [],
    ),
  ),
);

const resolveJobs = Effect.map(
  helperCommands,
  Arr.filter((cmd) => cmd[0] === "resolve-user"),
);

layer(TestStore.platform, { buildPerTest: true })("image users and first-mount owners", (it) => {
  it.effect("refuses a named user change over a volume the server keeps that is not theirs", () =>
    onNode(function* (node) {
      yield* withImage(NAMED, "appuser");
      const data = yield* unownedVolume(node, "data");
      const keeper = yield* created(
        node,
        app("keeper", NAMED, [{ volumeId: data.id, target: "/app/data" }], {
          uid: 3000,
          gid: 3000,
        }),
      );
      const sent = yield* node.send.patch(`/api/units/${keeper.id}`, node.cookie, {
        revision: keeper.revision,
        process: { image: NAMED, user: { uid: 4000, gid: 4000 } },
      });
      yield* status(sent, 422);
      assert.include(yield* answerText(sent.json), "belongs to 3000:3000");
      const runsAs = yield* userOf(node, "keeper");
      assert.deepStrictEqual(runsAs, { uid: 3000, gid: 3000 });
    }),
  );

  it.effect("refuses an image's user over a volume another user already owns", () =>
    onNode(function* (node) {
      yield* withImage(NAMED, "appuser");
      const owned = yield* node.send
        .post(`/api/projects/${node.project.id}/volumes`, node.cookie, {
          name: "owned",
          capBytes: 64 * 1024 * 1024,
          ownerUid: 2000,
          ownerGid: 2000,
        })
        .pipe(bodyAs(Runtime.Volume));
      // The image's user is not known yet when asked: pinning the image checks it.
      const error = yield* failedCreate(
        node,
        app("nohorny", NAMED, [{ volumeId: owned.id, target: "/app/data" }]),
      );
      assert.include(error, "belongs to 2000:2000");
      assert.include(error, "runs as 1001:1001");
      const unit = yield* unitNamed(node, "nohorny");
      assert.isTrue(Option.isNone(unit), "the create is undone whole");
      const after = yield* volumeOf(node, owned.id);
      assert.deepStrictEqual([after.ownerUid, after.ownerGid], [2000, 2000]);
    }),
  );

  it.effect("runs a server created directly as its image's user, its volumes made theirs", () =>
    onNode(function* (node) {
      yield* withImage(NAMED, "appuser");
      const data = yield* unownedVolume(node, "data");
      const made = yield* createdDirectly(node, {
        name: "nohorny",
        kind: "app",
        process: { image: NAMED },
        mounts: [
          { volumeId: data.id, target: "/app/data" },
          { create: { name: "fresh", capBytes: 64 * 1024 * 1024 }, target: "/app/fresh" },
        ],
        start: true,
      });
      assert.strictEqual(made.state, "done", made.error ?? "");
      const runsAs = yield* userOf(node, "nohorny");
      assert.deepStrictEqual(runsAs, { uid: 1001, gid: 1001 });
      const unit = yield* Effect.flatMap(unitNamed(node, "nohorny"), Effect.fromOption);
      assert.strictEqual(unit.observedState, "running");
      const mounts = unit.config?.mounts ?? [];
      const owners = yield* Effect.forEach(
        mounts,
        (mount) =>
          Effect.map(
            volumeOf(node, mount.volumeId),
            (volume) => `${volume.name} ${volume.ownerUid}:${volume.ownerGid}`,
          ),
        { concurrency: 1 },
      );
      assert.sameMembers(owners, ["data 1001:1001", "fresh 1001:1001"]);
      const fresh = yield* Effect.fromOption(
        Arr.findFirst(mounts, (mount) => mount.target === "/app/fresh"),
      );
      const preparation = yield* preparationOf(fresh.volumeId);
      assert.isTrue(isPrepared(preparation ?? {}));
      const adopted = yield* volumeOf(node, data.id);
      assert.isAbove(adopted.revision, data.revision);
      const commands = yield* helperCommands;
      assert.deepInclude(commands, ["chown", "-R", "-h", "1001:1001", "/v"]);
      const resolved = yield* resolveJobs;
      assert.lengthOf(resolved, 1);

      // Owned now: someone else is refused, explicitly in the request...
      const explicit = yield* node.send.post(
        `/api/projects/${node.project.id}/units`,
        node.cookie,
        {
          name: "other",
          kind: "app",
          process: { image: NAMED, user: { uid: 2000, gid: 2000 } },
          mounts: [{ volumeId: data.id, target: "/srv" }],
        },
      );
      assert.strictEqual(explicit.status, 422);
      const refusal = yield* jsonText(explicit.json);
      assert.include(refusal, "belongs to 1001:1001");
      const other = yield* unitNamed(node, "other");
      assert.isTrue(Option.isNone(other));

      // ...and from its image's user once the image is pinned, which refuses its process.
      yield* withImage("ghcr.io/acme/staff:1", "2000:2000");
      const staff = yield* createdDirectly(node, {
        name: "staff",
        kind: "app",
        process: { image: "ghcr.io/acme/staff:1" },
        mounts: [{ volumeId: data.id, target: "/srv" }],
      });
      assert.strictEqual(staff.state, "failed");
      assert.include(staff.error ?? "", "belongs to 1001:1001");
      assert.include(staff.error ?? "", "runs as 2000:2000");
      const still = yield* volumeOf(node, data.id);
      assert.deepStrictEqual([still.ownerUid, still.ownerGid], [1001, 1001]);
      const unpinned = yield* unitNamed(node, "staff");
      assert.isTrue(Option.isNone(unpinned), "the create is undone whole");
    }),
  );
});
