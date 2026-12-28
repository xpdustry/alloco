/**
 * A save or an upload is decided on the place its path lands: the authorizer checks its caller in
 * the very transaction that sees the path still lands there. A mount moved while the change
 * waited for the volume refuses it instead of landing it where nobody meant it to.
 */
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { onNode } from "./TestFiles.ts";
import * as UnitFiles from "./UnitFiles.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const encoder = new TextEncoder();

layer(TestStore.platform, { buildPerTest: true })("A UnitFiles change whose mount moved", (it) => {
  it.effect("is refused once its path no longer lands where it was decided", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles.UnitFiles;
        const writes = yield* VolumeWrites;
        const commits = yield* CommitCoordinator;
        const host = yield* FakeHostControl;
        const changes = {
          save: (path: string) => files.writeFile(admin, unit, path, encoder.encode("x")),
          folder: (path: string) => files.mkdir(admin, unit, path),
          upload: (path: string) => files.createUpload(admin, unit, path, 1),
        };
        const moveMount = (target: string) =>
          commits.commit(
            WriteSql.use((sql) =>
              Effect.as(sql`UPDATE mount SET target = ${target} WHERE unit_id = ${unit}`, {
                result: undefined,
              }),
            ),
          );
        const seen: Record<string, string> = {};
        yield* host.addDirectory(`${directory}/a`);
        // Away, the path lands in no volume; deeper, it lands elsewhere in the same one.
        for (const [move, target] of [
          ["away", "/elsewhere"],
          ["deeper", "/data/a"],
        ] as const) {
          for (const [name, change] of Object.entries(changes)) {
            yield* moveMount("/data");
            const held = yield* Deferred.make<void>();
            const holding = yield* Effect.forkChild(
              writes.serialize(volume.id, Deferred.await(held)),
            );
            yield* Effect.yieldNow;
            // Resolved now, it then waits for the volume while the server's mount moves.
            const pending = yield* Effect.forkChild(
              change(`/data/a/${move}-${name}`).pipe(Effect.result),
            );
            yield* Effect.yieldNow;
            yield* moveMount(target);
            yield* Deferred.succeed(held, undefined);
            yield* Fiber.join(holding);
            const result = yield* Fiber.join(pending);
            seen[`${move} ${name}`] =
              result._tag === "Success"
                ? "landed"
                : `${result.failure._tag}: ${"reason" in result.failure ? String(result.failure.reason) : ""}`;
            for (const where of [`a/${move}-${name}`, `${move}-${name}`]) {
              const entry = yield* host.entry(`${directory}/${where}`);
              assert.isUndefined(entry, `${where} landed in the volume`);
            }
          }
        }
        const refused =
          "FilesPathRefused: the path now points somewhere else. Reload and try again.";
        assert.deepStrictEqual(seen, {
          "away save": refused,
          "away folder": refused,
          "away upload": refused,
          "deeper save": refused,
          "deeper folder": refused,
          "deeper upload": refused,
        });
      }),
    ),
  );
});
