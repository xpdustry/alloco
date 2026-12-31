/** Deploys on a server that rolls back: real health checks, crashes, volumes and node restarts. */
import { type Ids, Sources } from "@alloco/contract";
import { as } from "@alloco/server/api/TestHttp.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as UnitSources from "@alloco/server/units/UnitSources.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { edited, ended, unitOf } from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const image = (command: string, check: string, setup = "") =>
  Lab.build(
    "alloco-lab/rollback",
    `FROM alpine:3.25
${setup}
HEALTHCHECK --interval=1s --timeout=1s CMD ${check}
CMD ["sh","-c","${command}"]
`,
  ).pipe(Effect.flatMap((id) => Lab.served(id, "alloco-lab/rollback")));

const GOOD = image("sleep 3600", "test ! -f /data/incompatible");

const watched = Effect.fn("watched")(function* (scene: Lab.Scene) {
  const unit = yield* Lab.created(scene, {
    name: "web",
    kind: "app",
    start: true,
    mounts: [{ volumeId: scene.volume.id, target: "/data" }],
    process: {
      image: yield* GOOD,
      user: { uid: 1000, gid: 1000 },
      readiness: { type: "docker", timeoutSeconds: 7 },
      stopGraceSeconds: 1,
    },
    limits: { cpuMillis: 500, memoryMiB: 128, pidsLimit: 512 },
  });
  yield* Lab.until(unitOf(scene, unit.id), ({ runtime }) => runtime.ready);
  yield* edited(scene, unit.id, { rollback: { watchSeconds: 3, backups: true } });
  return unit.id;
});

const deploy = Effect.fn("deploy")(function* (scene: Lab.Scene, id: Ids.UnitId, to: string) {
  const sent = yield* scene.send.post(`/api/units/${id}/actions/deploy`, scene.cookie, {
    source: { kind: "image", image: to },
  });
  return (yield* as(Sources.DeployResult)(sent.json)).operationId;
});

const read = <A, E>(query: Effect.Effect<A, E, ReadSql>) =>
  ReadDb.use((readDb) => readDb.read(query));

const isOn = (id: Ids.UnitId, wanted: string) =>
  Effect.map(read(UnitSources.read(id)), ({ current }) =>
    assert.strictEqual(current?.image, wanted),
  );

layer(Lab.platform, { excludeTestServices: true })("Lab: automatic rollback", (it) => {
  it.effect("goes back from a hang and a crash, keeps the data, and tries only once", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/data/eula.txt");
        const id = yield* watched(scene);
        const good = yield* GOOD;
        const attempt = Effect.fn("attempt")(function* (command: string, check: string) {
          const built = yield* image(command, check);
          return yield* deploy(scene, id, built).pipe(Effect.flatMap(ended));
        });

        const hung = yield* attempt("echo kept > /data/write && sleep 3600", "false");
        assert.strictEqual(hung.state, "failed");
        assert.match(hung.error ?? "", /^The new image was not ready in time/u);
        assert.include(hung.error, `The server went back to ${good}.`);
        assert.match(hung.error ?? "", /Safety backups: bak_/u);
        yield* isOn(id, good);
        const server = yield* Lab.serverOf(id);
        const written = yield* Lab.exec(server, ["cat", "/data/write"]);
        assert.strictEqual(written, "kept");

        const crashed = yield* attempt("sleep 3; exit 1", "true");
        assert.match(crashed.error ?? "", /^The new image crashed after it was ready/u);
        yield* isOn(id, good);
        const { runtime } = yield* unitOf(scene, id);
        assert.isTrue(runtime.ready);

        yield* edited(scene, id, { rollback: { watchSeconds: 30, backups: false } });
        const sick = yield* attempt("sleep 3; touch /tmp/sick; sleep 3600", "test ! -f /tmp/sick");
        assert.match(sick.error ?? "", /^The new image stopped passing its readiness check/u);
        yield* isOn(id, good);
        yield* edited(scene, id, { rollback: { watchSeconds: 3, backups: true } });

        // A volume cannot be mounted over a file.
        const blocked = yield* image("sleep 3600", "true", "RUN touch /data");
        const unstarted = yield* deploy(scene, id, blocked).pipe(Effect.flatMap(ended));
        assert.strictEqual(unstarted.state, "failed");
        assert.match(unstarted.error ?? "", /^The new image could not start/u);
        yield* isOn(id, good);
        assert.isTrue((yield* unitOf(scene, id)).runtime.ready);

        const broken = yield* attempt("touch /data/incompatible && sleep 3600", "false");
        assert.match(broken.error ?? "", /but that one was not ready in time.* too\./u);
        yield* isOn(id, good);

        const better = yield* image("rm -f /data/incompatible; sleep 3600", "true");
        const passed = yield* deploy(scene, id, better).pipe(Effect.flatMap(ended));
        assert.strictEqual(passed.state, "done", passed.error ?? "");
        yield* isOn(id, better);
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect("still goes back when alloco restarts while it watches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const persisted = {
        root: yield* Lab.scratch("node-"),
        store: yield* Lab.scratch("store-"),
      };
      yield* fs.chmod(persisted.store, 0o700);
      const { id, good, operation } = yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const scene = yield* Lab.setUp("/data/eula.txt");
            const id = yield* watched(scene);
            yield* edited(scene, id, { rollback: { watchSeconds: 600, backups: true } });
            const crashes = yield* image("sleep 12; exit 1", "true");
            const operation = yield* deploy(scene, id, crashes);
            yield* Lab.until(
              read(UnitSources.view(id, null)),
              (view) => view.deploy?.state === "watching",
            );
            yield* Lab.until(unitOf(scene, id), ({ runtime }) => runtime.ready);
            return { id, good: yield* GOOD, operation };
          }),
        { ...persisted, keep: true },
      );
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const { state, error } = yield* ended(operation);
            assert.strictEqual(state, "failed");
            assert.match(error ?? "", /^The new image crashed after it was ready/u);
            yield* isOn(id, good);
            yield* Lab.noLockOrderViolations;
          }),
        persisted,
      );
    }),
  );
});
