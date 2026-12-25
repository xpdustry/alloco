import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type * as Native from "../../host/Native.ts";
import { EngineConflict } from "../EngineErrors.ts";
import { Leases, Snapshots } from "./ContainerdMessages.ts";
import * as Subject from "./Snapshots.ts";
import * as TestConnection from "./TestConnection.ts";

const EBUSY = { ok: false, errno: 16 } as const;
const refused = EngineConflict.make({ operation: "remove", detail: "in use" });
const overlay = {
  mounts: [
    { type: "overlay", source: "overlay", options: ["upperdir=/s/1/fs", "workdir=/s/1/work"] },
  ],
};

const making = (
  changes: Partial<Native.ContainerLibc>,
  remove: Effect.Effect<object, EngineConflict>,
) => {
  const { connection, calls } = TestConnection.make([
    TestConnection.on(Snapshots.Mounts, () => Effect.succeed(overlay)),
    TestConnection.on(Snapshots.View, () => Effect.succeed(overlay)),
    TestConnection.on(Snapshots.Remove, () => remove),
    TestConnection.on(Leases.Create, () => Effect.succeed({})),
    TestConnection.on(Leases.Delete, () => Effect.succeed({})),
  ]);
  const removed: Array<string> = [];
  const snapshots = Subject.make({
    connection,
    libc: TestConnection.libc({
      setProjectQuota: (_, projectId, { bytesCap }) => {
        calls.push(`quota ${projectId} ${bytesCap}`);
        return { ok: true, value: undefined };
      },
      ...changes,
    }),
    host: {
      setVolumeQuota: () => Effect.void,
      getVolumeQuotaUsage: () => Effect.die("not asked"),
    },
    fs: FileSystem.makeNoop({
      makeDirectory: () => Effect.void,
      remove: (path) => Effect.sync(() => removed.push(path)),
    }),
    viewsDir: "/run/views",
  });
  return { snapshots, calls, removed };
};

it.effect("limits a root filesystem until it is gone", () =>
  Effect.gen(function* () {
    const kept = making({}, Effect.fail(refused));
    yield* Effect.flip(kept.snapshots.remove("remove", "c", 9));
    assert.deepStrictEqual(kept.calls, ["Mounts", "Remove"]);
    const gone = making({}, Effect.succeed({}));
    yield* gone.snapshots.remove("remove", "c", 9);
    assert.deepStrictEqual(gone.calls, ["Mounts", "Remove", "quota 9 0"]);
  }),
);

it.effect("never deletes what is below a mount that stayed", () =>
  Effect.gen(function* () {
    const emptied: Array<string> = [];
    const { snapshots, removed } = making(
      {
        unmount: () => EBUSY,
        removeEmptyDir: (path) => {
          emptied.push(path);
          return EBUSY;
        },
      },
      Effect.succeed({}),
    );
    const user = yield* snapshots.imageUser("resolve user", { chainId: "sha256:a", user: "5:6" });
    assert.deepStrictEqual(user, { uid: 5, gid: 6 });
    assert.strictEqual(emptied.length, 1);
    assert.deepStrictEqual(removed, []);
  }),
);
