import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { EngineConflict } from "../EngineErrors.ts";
import { Snapshots } from "./ContainerdMessages.ts";
import * as Subject from "./Snapshots.ts";
import * as TestConnection from "./TestConnection.ts";

const refused = EngineConflict.make({ operation: "remove", detail: "in use" });
const overlay = {
  mounts: [
    { type: "overlay", source: "overlay", options: ["upperdir=/s/1/fs", "workdir=/s/1/work"] },
  ],
};

const making = (remove: Effect.Effect<object, EngineConflict>) => {
  const { connection, calls } = TestConnection.make([
    TestConnection.on(Snapshots.Mounts, () => Effect.succeed(overlay)),
    TestConnection.on(Snapshots.Remove, () => remove),
  ]);
  const snapshots = Subject.make({
    connection,
    libc: TestConnection.libc({
      setProjectQuota: (_, projectId, { bytesCap }) => {
        calls.push(`quota ${projectId} ${bytesCap}`);
        return { ok: true, value: undefined };
      },
    }),
    host: {
      setVolumeQuota: () => Effect.void,
    },
    fs: FileSystem.makeNoop({}),
    viewsDir: "/run/views",
  });
  return { snapshots, calls };
};

it.effect("limits a root filesystem until it is gone", () =>
  Effect.gen(function* () {
    const kept = making(Effect.fail(refused));
    yield* Effect.flip(kept.snapshots.remove("remove", "c", 9));
    assert.deepStrictEqual(kept.calls, ["Mounts", "Remove"]);
    const gone = making(Effect.succeed({}));
    yield* gone.snapshots.remove("remove", "c", 9);
    assert.deepStrictEqual(gone.calls, ["Mounts", "Remove", "quota 9 0"]);
  }),
);
