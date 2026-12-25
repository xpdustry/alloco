import { Catalog, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { as, jsonText, refused } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { booted, created, edited, game, powered, setUp, theGame, volumeIn } from "#TestNode.ts";

layer(TestStore.platform, { buildPerTest: true })("labs/node/Unit mounts", (it) => {
  it.effect("refuses to mount another project's volume, naming none of its servers", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const elsewhere = yield* node
          .send(`/v1/orgs/${node.org}/projects`, {
            method: "POST",
            cookie: node.cookie,
            json: { name: "elsewhere" },
          })
          .pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
        const shared = yield* volumeIn(node, elsewhere.id, "shared");
        const message = `${shared.id} belongs to another project; a server mounts only its own project's volumes.`;
        const made = yield* refused(
          node.send(`/v1/projects/${node.project.id}/units`, {
            method: "POST",
            cookie: node.cookie,
            json: { ...game(node), mounts: [{ volumeId: shared.id, target: "/data" }] },
          }),
          422,
        );
        assert.strictEqual(made.detail, message);

        const unit = yield* created(node, game(node));
        const edited = yield* refused(
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: {
              revision: unit.revision,
              mounts: [
                { volumeId: node.volume.id, target: "/data" },
                { volumeId: shared.id, target: "/shared" },
              ],
            },
          }),
          422,
        );
        assert.strictEqual(edited.detail, message);

        const listed = yield* node
          .send(`/v1/projects/${elsewhere.id}/volumes`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => jsonText(sent.json)));
        assert.notInclude(listed, unit.id, "no server of another project mounts its volumes");
      }),
    ),
  );

  it.effect("refuses a volume mounted inside another, on create and on edit", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const maps = yield* volumeIn(node, node.project.id, "maps");
        const nested = [
          { volumeId: node.volume.id, target: "/data" },
          { volumeId: maps.id, target: "/data/maps" },
        ];
        const made = yield* refused(
          node.send(`/v1/projects/${node.project.id}/units`, {
            method: "POST",
            cookie: node.cookie,
            json: { ...game(node), mounts: nested },
          }),
          422,
        );
        assert.match(made.detail, /^\/data(\/maps)?: overlaps the mount at \/data(\/maps)?$/);

        const unit = yield* created(node, game(node));
        const changed = yield* refused(
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision: unit.revision, mounts: nested },
          }),
          422,
        );
        assert.match(changed.detail, /overlaps the mount at/);
        const kept = yield* theGame(node);
        assert.deepStrictEqual(
          Arr.map(kept.config?.mounts ?? [], (mount) => mount.target),
          ["/data"],
        );
      }),
    ),
  );

  it.effect("mounts, remounts read-only and detaches a volume on a running server", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, game(node));
        const maps = yield* volumeIn(node, node.project.id, "maps");
        // Each edit is saved, then the running server restarts into it.
        const remounted = Effect.fn("remounted")(function* (mounts: ReadonlyArray<object>) {
          const saved = yield* edited(node, paper.id, { mounts });
          assert.isTrue(saved.config?.pendingRestart, "the running container waits for a restart");
          return yield* powered(node, paper.id, "restart");
        });
        const mountsOfLatest = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
          Effect.map(control.created, (made) => {
            const servers = Arr.filter(
              made,
              ({ resolved }) => resolved.labels[Label.kind] === "server",
            );
            return Arr.map(servers.at(-1)?.resolved.mounts ?? [], (mount) => [
              mount.target,
              mount.readOnly,
            ]);
          }),
        );
        const config = Effect.map(theGame(node), (unit) =>
          Arr.map(unit.config?.mounts ?? [], (mount) => [
            mount.volumeName,
            mount.target,
            mount.readOnly,
          ]),
        );

        yield* remounted([
          { volumeId: node.volume.id, target: "/data" },
          { volumeId: maps.id, target: "/maps" },
        ]);
        const attached = yield* config;
        assert.deepStrictEqual(attached, [
          ["world", "/data", false],
          ["maps", "/maps", false],
        ]);
        const attachedOnEngine = yield* mountsOfLatest;
        assert.includeDeepMembers(attachedOnEngine, [
          ["/data", false],
          ["/maps", false],
        ]);
        const restarted = yield* theGame(node);
        assert.strictEqual(restarted.observedState, "running");

        yield* remounted([
          { volumeId: node.volume.id, target: "/data" },
          { volumeId: maps.id, target: "/maps", readOnly: true },
        ]);
        const readOnly = yield* config;
        assert.deepStrictEqual(readOnly, [
          ["world", "/data", false],
          ["maps", "/maps", true],
        ]);
        const readOnlyOnEngine = yield* mountsOfLatest;
        assert.includeDeepMembers(readOnlyOnEngine, [["/maps", true]]);

        const saved = yield* edited(node, paper.id, {
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
        });
        const detached = yield* config;
        assert.deepStrictEqual(detached, [["world", "/data", false]]);
        assert.isTrue(saved.config?.pendingRestart);
        const volume = yield* node
          .send(`/v1/volumes/${maps.id}`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Runtime.VolumeSnapshot)(sent.json)));
        assert.deepStrictEqual(volume.volume.mounters, []);
        yield* powered(node, paper.id, "restart");
        const last = yield* mountsOfLatest;
        assert.isFalse(Arr.some(last, ([target]) => target === "/maps"));
      }),
    ),
  );
});
